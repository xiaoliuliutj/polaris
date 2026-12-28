/**
 * 子代理执行体（方向五 · 初始阶段）
 *
 * 任务分两类：日常任务由 Polaris 主模型自己做；代码修改类任务派给子代理。
 * 子代理走 OpenAI 兼容 /chat/completions（带工具循环），在 git worktree 隔离工作区里改代码。
 * 子代理没额度 / 鉴权不可用（401/402/403/429 或余额不足）→ 标 quota_exhausted，
 * 主模型收到该信号后退化为自己做。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { userDir, ensureUserDirs } from './paths.mjs'
import { readJson, writeJson, ensureDir } from './json-store.mjs'
import { newId } from '../../packages/shared/ids.mjs'

const execFileAsync = promisify(execFile)

const DEFAULT_WAIT_MS = 8000
const MAX_WAIT_MS = 60000
const MAX_TOOL_CALLS_DEFAULT = 60
const MAX_CMD_TIMEOUT_MS = 120000
const MAX_READ_CHARS = 20000
const MAX_TOOL_RESULT = 16000
const NOTIFICATION_REASON_MAX_CHARS = 100
const PROTECTED_PATTERN = /(^|\/)(\.env(\..*)?|credentials?\.json|id_rsa|id_ed25519|.*\.pem|.*\.key)$/i

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'quota_exhausted'])
const DISPATCH_STAGE_CHAIN = [
  { name: 'selfcheck', stateFile: 'workspace/selfcheck-state.json', requiredStatus: 'done', taskIdsField: 'taskIds', terminalStatuses: ['completed', 'failed', 'cancelled', 'quota_exhausted'] },
  { name: 'auto-evolve', profiles: ['auto-evolve'] },
]
const OUTCOME_RULES = [
  {
    key: 'completed_merge_failed',
    match: (task) => task.status === 'completed' && task.merge?.merged === false,
    stage: 'merge',
    reasonCode: 'MERGE_FAILED',
    next: '检查合并错误并手动合并或修复冲突',
    label: '完成但自动合并失败',
    details: (task) => [task.merge?.error, task.error?.message, task.result?.summary],
  },
  {
    key: 'completed_review_failed',
    match: (task) => task.status === 'completed' && task.autoReview?.ok === false,
    stage: 'auto_review',
    reasonCode: 'AUTO_REVIEW_FAILED',
    next: '手动检查改动并用 subagent.review 给出验收结论',
    label: '完成但自动验收失败',
    details: (task) => [task.review?.feedback, task.autoReview?.feedback, task.autoReview?.error, task.error?.message, task.result?.summary],
  },
  {
    key: 'completed_merged',
    match: (task) => task.status === 'completed' && task.merge?.merged === true,
    stage: 'merge',
    reasonCode: 'COMPLETED_MERGED',
    next: '检查已合并的改动，继续后续工作',
    label: '已完成并合并',
    details: (task) => [task.result?.summary, '验收通过，代码已合并'],
  },
  {
    key: 'completed_reviewed',
    match: (task) => task.status === 'completed' && task.review?.verdict === 'pass',
    stage: 'auto_review',
    reasonCode: 'COMPLETED_REVIEWED',
    next: '检查验收通过的改动，继续后续工作',
    label: '已完成并通过验收',
    details: (task) => [task.result?.summary, '代码已完成且验收通过'],
  },
  {
    key: 'completed',
    match: (task) => task.status === 'completed',
    stage: 'completion',
    reasonCode: 'COMPLETED',
    next: '用 subagent.review 检查并确认改动',
    label: '已完成，等待验收',
    details: (task) => [task.result?.summary, '代码执行已完成，等待验收'],
  },
  {
    key: 'quota_exhausted',
    match: (task) => task.status === 'quota_exhausted',
    stage: 'execution',
    reasonCode: 'QUOTA_EXHAUSTED',
    next: '检查额度或配置后重试，也可以由主模型继续完成任务',
    label: '因额度或服务不可用而停止',
    details: (task) => [task.error?.message, task.result?.summary, '子代理额度或服务不可用'],
  },
  {
    key: 'cancelled',
    match: (task) => task.status === 'cancelled',
    stage: 'cancellation',
    reasonCode: (task) => task.cancellation?.code || (task.error?.code === 'SYSTEM_CANCELLED' ? 'SYSTEM_CANCELLED' : 'USER_CANCELLED'),
    next: '确认取消原因后，需要时重新派单继续任务',
    label: '已取消',
    details: (task) => [task.cancellation?.reason, task.error?.message, '任务被取消'],
  },
  {
    key: 'review_rejected',
    match: (task) => task.status === 'failed' && (task.error?.code === 'SUBAGENT_REVIEW_REJECTED' || task.review?.verdict === 'reject'),
    stage: 'auto_review',
    reasonCode: 'REVIEW_REJECTED',
    next: '根据验收反馈修复后重新派单',
    label: '验收未通过，任务失败',
    details: (task) => [task.review?.feedback, task.error?.message, task.result?.summary],
  },
  {
    key: 'failed',
    match: (task) => task.status === 'failed',
    stage: 'execution',
    reasonCode: (task) => task.error?.code || 'SUBAGENT_FAILED',
    next: '根据错误摘要修复配置或代码后重新派单',
    label: '执行失败',
    details: (task) => [task.review?.feedback, task.error?.message, task.result?.summary],
  },
]

function buildTerminalOutcome(task) {
  if (!task || !TERMINAL_STATUSES.has(task.status)) return null
  const rule = OUTCOME_RULES.find((candidate) => candidate.match(task)) || OUTCOME_RULES[OUTCOME_RULES.length - 1]
  const reasonCode = typeof rule.reasonCode === 'function' ? rule.reasonCode(task) : rule.reasonCode
  const detail = notificationSummary(...rule.details(task))
  return {
    key: rule.key,
    stage: rule.stage,
    status: task.status,
    reasonCode,
    detail,
    reason: { code: reasonCode, detail },
    next: rule.next,
    label: rule.label,
  }
}

const OUTCOME_MESSAGE_TEMPLATE = ({ outcome }) => `主人，子代理任务${outcome.label}。阶段：${outcome.stage}；原因：${outcome.detail}；下一步：${outcome.next}。本喵会按安排处理喵～`

function formatOutcomeMessage(outcome) {
  return OUTCOME_MESSAGE_TEMPLATE({ outcome })
}

function nowIso() { return new Date().toISOString() }

function notificationSummary(...candidates) {
  for (const candidate of candidates) {
    const text = String(candidate ?? '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    return text.length > NOTIFICATION_REASON_MAX_CHARS
      ? `${text.slice(0, NOTIFICATION_REASON_MAX_CHARS)}…`
      : text
  }
  return '原因暂未记录'
}

function subagentErr(code, message, extra = {}) {
  const err = new Error(message)
  err.code = code
  Object.assign(err, extra)
  return err
}

function isQuotaResponse(status, bodyText) {
  if ([401, 402, 403, 429].includes(Number(status))) return true
  return /quota|insufficient|billing|balance|余额|欠费|额度|rate.?limit|too many requests/i.test(String(bodyText || ''))
}

function parseReviewerVerdict(text) {
  const raw = String(text || '').trim()
  if (!raw) return null
  let body = raw
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) body = fence[1]
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start >= 0 && end > start) body = body.slice(start, end + 1)
  try {
    const obj = JSON.parse(body)
    const v = String(obj.verdict || obj.result || '').trim().toLowerCase()
    if (v === 'pass' || v === 'reject') return { verdict: v, feedback: String(obj.feedback || obj.reason || '').slice(0, 500) }
  } catch {}
  return null
}

function formatReviewDiffEvidence(diff) {
  const full = String(diff || '')
  if (!full) return '（无 diff）'
  const blocks = full.split(/(?=^diff --git )/m).filter(Boolean)
  if (blocks.length < 2) return `完整 diff（单文件，${full.length} 字符）：\n${full}`
  return blocks.map((block) => {
    const header = block.match(/^diff --git a\/(.*?) b\/(.*?)$/m)
    const file = header?.[2] || '未知文件'
    const added = (block.match(/^\+(?!\+).*$/gm) || []).length
    const removed = (block.match(/^-(?!--).*$/gm) || []).length
    return `文件块：${file}（完整内容，${block.length} 字符；+${added}/-${removed} 行摘要）\n${block}`
  }).join('\n')
}

function resolveInside(root, relPath) {
  const rel = String(relPath || '.').trim() || '.'
  const resolved = path.resolve(root, rel)
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw subagentErr('SUBAGENT_BAD_PATH', `路径越界：${rel}`)
  }
  return resolved
}

const SUBAGENT_SYSTEM_PROMPT = `你是 Polaris 的代码子代理，负责按任务书在隔离的 git worktree 里完成代码修改。
规则：
- 只能通过工具操作当前工作区内的文件；路径不能越出工作区。
- 不要触碰 .env、凭证、密钥等受保护文件。
- 不要执行 git push、sudo、rm -rf 等危险命令；不要修改任务范围之外的东西。
- 用能完整解决问题的最小改动；不提前抽象、不新增任务未要求的配置、开关或兼容层。
- 严守任务范围；只处理明确要求和完成任务必需的阻塞项，其他发现记入交付说明。
- 不写空 catch 或层层兜底来掩盖错误；在最有意义的一层明确报错。只在有明确理由且可测试时容错。
- 修复同类问题时采用通用契约、配置或规则，不按单个样例、名字、模型、框架、路径写特例分支；检查同类 provider、协议和平台是否同样适用。
- 若有做不完或做不了的事项，明确列为未完成项，不留半成品或假成功。
- 完成后给出简短总结：改了什么、涉及哪些文件、有没有未完成项；不要编造没做的修改。`

const SUBAGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: '列出工作区目录（最多 200 条，跳过 .git / node_modules）',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '相对工作区根的目录，默认 .' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取工作区内的文本文件',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '相对工作区根的文件路径' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: '写入（覆盖或新建）工作区内的文件',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对工作区根的文件路径' },
          content: { type: 'string', description: '完整文件内容' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: '把文件中的一段原文替换成新内容（old 必须在文件中出现一次）',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对工作区根的文件路径' },
          old: { type: 'string', description: '要被替换的原文' },
          new: { type: 'string', description: '替换后的新内容' },
        },
        required: ['path', 'old', 'new'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: '在工作区根目录执行 shell 命令（如跑测试、构建；危险命令会被拒绝）',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的命令' },
          timeoutMs: { type: 'number', description: '超时毫秒，默认 120000' },
        },
        required: ['command'],
      },
    },
  },
]

function runBash(cmd, cwd, timeoutMs, handle) {
  return new Promise((resolve) => {
    const child = execFile('bash', ['-lc', cmd], { cwd, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (handle && handle.child === child) handle.child = null
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
    if (handle) handle.child = child
  })
}

export class SubagentService {
  constructor({ config, dataDir, events = null, logger = console, env = process.env, fetchImpl = null, deliveryStore = null, flush = null, sessionStore = null }) {
    this.config = config || {}
    this.dataDir = dataDir
    this.events = events
    this.logger = logger || console
    this.env = env
    this.deliveryStore = deliveryStore
    this.flush = typeof flush === 'function' ? flush : null
    this.sessionStore = sessionStore
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null)
    this.queue = []
    this.running = new Map()
    // 合并会同时改动目标仓库的 index/HEAD；同一进程内按仓库串行，避免并发
    // 任务互相覆盖合并状态。不同仓库仍可并行合并。
    this.mergeLocks = new Map()
    this.cleanupTimer = null
    this.cleanupBootTimer = null
  }

  resolveConfig(profileName = 'default') {
    const base = this.config.subagent || {}
    const profiles = base.profiles && typeof base.profiles === 'object' ? base.profiles : {}
    const key = String(profileName || 'default')
    const profile = key !== 'default' && profiles[key] && typeof profiles[key] === 'object' ? profiles[key] : {}
    // 内置 reviewer 职能代理：不配置也能用（独立 profile/线程，继承默认模型配置），
    // 需要单独模型时在 subagent.profiles.reviewer 里覆盖即可。
    const sc = key === 'reviewer' ? { ...base, role: 'reviewer', ...profile } : { ...base, ...profile }
    const env = this.env || {}
    const baseUrl = String(sc.baseUrl || env.SUBAGENT_BASE_URL || '').trim().replace(/\/+$/, '')
    const model = String(sc.model || env.SUBAGENT_MODEL || '').trim()
    const apiKeyEnv = String(sc.apiKeyEnv || 'SUBAGENT_API_KEY')
    const apiKey = String(env[apiKeyEnv] || sc.apiKey || '').trim()
    return {
      profile: key,
      role: String(sc.role || 'developer').trim().toLowerCase() || 'developer',
      reviewerProfile: String(sc.reviewerProfile || base.reviewerProfile || '').trim(),
      enabled: sc.enabled !== false,
      baseUrl,
      model,
      reasoningEffort: String(sc.reasoningEffort || 'high'),
      apiKeyEnv,
      apiKey,
      maxConcurrent: Math.max(1, Number(sc.maxConcurrent) || 2),
      timeoutMs: Math.max(5000, Number(sc.timeoutMs) || 1800000),
      maxToolCalls: Math.max(1, Math.min(Number(sc.maxToolCalls) || MAX_TOOL_CALLS_DEFAULT, 200)),
      executor: String(sc.executor || 'codex').toLowerCase() === 'api' ? 'api' : 'codex',
      codexBin: String(sc.codexBin || env.SUBAGENT_CODEX_BIN || 'codex'),
      autoReview: sc.autoReview !== false,
      autoMerge: sc.autoMerge !== false,
      notify: sc.notify !== false,
      threadIdleMinutes: Math.max(1, Number(sc.threadIdleMinutes) || 120),
      cleanupHour: Number.isInteger(Number(sc.cleanupHour)) && Number(sc.cleanupHour) >= 0 && Number(sc.cleanupHour) <= 23
        ? Number(sc.cleanupHour)
        : 4,
    }
  }

  hasProfile(profileName) {
    if (!profileName || profileName === 'default') return true
    if (profileName === 'reviewer') return true
    const profiles = this.config.subagent?.profiles
    return !!(profiles && typeof profiles === 'object' && profiles[profileName])
  }

  // ── 存储 ────────────────────────────────────────────────────────────────
  _dir(userId) {
    ensureUserDirs(this.dataDir, userId)
    const dir = path.join(userDir(this.dataDir, userId), 'subagents')
    ensureDir(dir)
    return dir
  }

  _file(userId, taskId) { return path.join(this._dir(userId), `${taskId}.json`) }
  _logFile(userId, taskId) { return path.join(this._dir(userId), `${taskId}.log.jsonl`) }
  _read(userId, taskId) { return readJson(this._file(userId, taskId), null) }

  _today() {
    const timeZone = this.config.scheduler?.timezone || 'Asia/Shanghai'
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
    return `${values.year}-${values.month}-${values.day}`
  }

  /**
   * 代码层的 auto-evolve 额度停机检查：当天 auto-evolve-state.json 里 quotaExhausted=true 时
   * 不再派 auto-evolve 任务（跨天自动失效），不依赖任何 agent 提示。
   */
  _autoEvolveQuotaStopped(userId) {
    const file = path.join(userDir(this.dataDir, userId), 'workspace/auto-evolve-state.json')
    const state = readJson(file, null)
    return !!(state && state.date === this._today() && state.quotaExhausted === true)
  }

  /** 注册终态回调（service/index 里接 SubagentAutopilot：自动续派 / 唤醒 / 额度停机） */
  setTerminalHandler(handler) {
    this.onTerminal = typeof handler === 'function' ? handler : null
  }

  _dispatchGate(userId, profile, origin, originExplicit = false) {
    if (originExplicit && origin === 'manual') return null
    const chain = Array.isArray(this.config.subagent?.dispatchStages)
      ? this.config.subagent.dispatchStages
      : DISPATCH_STAGE_CHAIN
    const stageIndex = chain.findIndex((stage) => stage?.name === origin || (Array.isArray(stage?.profiles) && stage.profiles.includes(profile)))
    if (stageIndex <= 0) return null
    const stage = chain[stageIndex]
    for (const prerequisite of chain.slice(0, stageIndex)) {
      if (!prerequisite?.stateFile) continue
      const file = path.join(userDir(this.dataDir, userId), prerequisite.stateFile)
      let state
      try { state = readJson(file, null) } catch { state = null }
      const defer = (reason, hint) => ({ deferred: true, reason, hint })
      if (!state || state.date !== this._today()) {
        return defer(`${prerequisite.name} 阶段今天尚未完成`, `完成今日 ${prerequisite.name} 阶段后再派发 ${stage.name} 任务`)
      }
      if (state.status !== prerequisite.requiredStatus) {
        return defer(`${prerequisite.name} 阶段状态为 ${state.status || 'missing'}，尚未完成`, `等待 ${prerequisite.name} 阶段完成后重试`)
      }
      const taskIds = Array.isArray(state[prerequisite.taskIdsField || 'taskIds']) ? state[prerequisite.taskIdsField || 'taskIds'] : []
      const terminalStatuses = new Set(prerequisite.terminalStatuses || ['completed', 'failed', 'cancelled'])
      const pending = taskIds.filter((taskId) => !terminalStatuses.has(this._read(userId, taskId)?.status))
      if (pending.length) {
        return defer(`${prerequisite.name} 阶段仍有任务未结束`, `等待任务 ${pending.join(', ')} 进入终态后再重试`)
      }
    }
    return null
  }

  _save(userId, task) {
    const prior = task?.taskId ? this._read(userId, task.taskId) : null
    const next = { ...(prior || {}), ...task, updatedAt: nowIso() }
    if (prior?.subagentNotification && !task.subagentNotification) {
      next.subagentNotification = prior.subagentNotification
    }
    const outcome = buildTerminalOutcome(next)
    if (outcome) next.outcome = outcome
    else if (['queued', 'running'].includes(next.status)) next.outcome = null
    writeJson(this._file(userId, next.taskId), next)
    return next
  }

  _log(userId, taskId, entry) {
    try { fs.appendFileSync(this._logFile(userId, taskId), JSON.stringify({ at: nowIso(), ...entry }) + '\n') } catch {}
  }

  _logTail(userId, taskId, lines = 12) {
    try {
      const all = fs.readFileSync(this._logFile(userId, taskId), 'utf8').trim().split('\n').filter(Boolean)
      return all.slice(-lines).map((l) => { try { return JSON.parse(l) } catch { return l } })
    } catch { return [] }
  }

  _emit(userId, type, data) {
    try { this.events?.emit?.(userId, type, data) } catch {}
  }

  _present(task) {
    if (!task) return null
    const outcome = task.outcome || buildTerminalOutcome(task)
    return {
      taskId: task.taskId,
      status: task.status,
      postProcessing: !!task.postProcessing,
      profile: task.profile || 'default',
      role: task.role || this.resolveConfig(task.profile).role,
      goal: task.brief?.goal || '',
      branch: task.workspace?.branch || null,
      worktree: task.workspace?.worktree || null,
      attempts: task.attempts || 0,
      quotaExhausted: task.status === 'quota_exhausted' || !!task.error?.quotaExhausted,
      error: task.error ? { code: task.error.code, message: task.error.message } : null,
      result: task.result
        ? {
          summary: task.result.summary,
          commit: task.result.commit || null,
          diffStat: task.result.diffStat || '',
          changedFiles: task.result.changedFiles || [],
        }
        : null,
      review: task.review || null,
      autoReview: task.autoReview || null,
      merge: task.merge || null,
      cancellation: task.cancellation || null,
      cancelReason: task.cancelReason || task.cancellation?.reason || null,
      outcome,
      next: outcome?.next || (task.status === 'completed'
        ? '用 subagent.review 验收'
        : task.status === 'quota_exhausted'
          ? '子代理没额度/不可用，退化为自己做'
          : task.status === 'queued' || task.status === 'running'
            ? '任务执行中，可用 subagent.status 查进度'
            : undefined),
    }
  }

  // ── 派单 / 查询 / 验收 / 取消 ─────────────────────────────────────────────
  async dispatch(userId, args = {}) {
    const goal = String(args.goal || '').trim()
    const workdir = String(args.workdir || this.config.subagent?.defaultWorkdir || '').trim()
    if (!goal) throw subagentErr('SUBAGENT_BAD_REQUEST', 'goal 不能为空')
    if (!workdir) throw subagentErr('SUBAGENT_BAD_REQUEST', 'workdir 不能为空（目标 git 仓库的云端路径）')
    const resolved = path.resolve(workdir)
    if (!fs.existsSync(resolved)) throw subagentErr('SUBAGENT_BAD_REQUEST', `workdir 不存在：${workdir}`)
    const profile = String(args.profile || 'default').trim() || 'default'
    if (!this.hasProfile(profile)) throw subagentErr('SUBAGENT_UNKNOWN_PROFILE', `未知子代理档位：${profile}`)
    const origin = String(args.origin || 'manual').trim() || 'manual'
    const deferred = this._dispatchGate(userId, profile, origin, args.origin !== undefined)
    if (deferred) return deferred
    if (origin === 'auto-evolve' && this._autoEvolveQuotaStopped(userId)) {
      return { deferred: true, quotaExhausted: true, reason: '子代理额度已耗尽，auto-evolve 今日停止派单', hint: '等子代理额度恢复或明天再继续' }
    }

    const task = {
      taskId: newId('sub'),
      userId,
      kind: 'code',
      profile,
      role: this.resolveConfig(profile).role,
      origin,
      status: 'queued',
      brief: {
        goal,
        workdir: resolved,
        acceptance: Array.isArray(args.acceptance) ? args.acceptance.map(String).filter(Boolean) : [],
        context: String(args.context || ''),
        testCommand: String(args.testCommand || '').trim(),
      },
      workspace: null,
      attempts: 0,
      maxAttempts: 2,
      result: null,
      error: null,
      cancellation: null,
      cancelReason: null,
      outcome: null,
      review: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      startedAt: null,
      finishedAt: null,
    }
    this._save(userId, task)
    this.queue.push({ userId, taskId: task.taskId })
    this._emit(userId, 'subagent.task.created', { task: this._present(task) })
    this._pump()

    const waitMs = args.waitSeconds === undefined
      ? DEFAULT_WAIT_MS
      : Math.max(0, Math.min(Number(args.waitSeconds) * 1000 || 0, MAX_WAIT_MS))
    const current = await this._waitFor(userId, task.taskId, waitMs)
    return this._present(current || task)
  }

  async _waitFor(userId, taskId, waitMs) {
    const deadline = Date.now() + waitMs
    let task = this._read(userId, taskId)
    while (waitMs > 0 && task && (['queued', 'running'].includes(task.status) || task.postProcessing) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
      task = this._read(userId, taskId)
    }
    return task
  }

  status(userId, taskId, { limit = 20 } = {}) {
    if (!taskId) return this.list(userId, { limit })
    const task = this._read(userId, taskId)
    if (!task) throw subagentErr('SUBAGENT_NOT_FOUND', '子代理任务不存在')
    return { ...this._present(task), brief: task.brief, log: this._logTail(userId, taskId) }
  }

  list(userId, { limit = 20 } = {}) {
    const dir = this._dir(userId)
    const rows = []
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      const t = readJson(path.join(dir, f), null)
      if (t) rows.push(t)
    }
    rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    return rows.slice(0, Math.max(1, Math.min(Number(limit) || 20, 100))).map((t) => this._present(t))
  }

  /** 正在排队/执行中的子代理任务（App 运行中标志用） */
  active(userId) {
    return this.list(userId, { limit: 100 }).filter((t) => t.status === 'queued' || t.status === 'running')
  }

  cancel(userId, taskId, options = {}) {
    const task = this._read(userId, taskId)
    if (!task) throw subagentErr('SUBAGENT_NOT_FOUND', '子代理任务不存在')
    if (!['queued', 'running'].includes(task.status)) return this._present(task)
    const idx = this.queue.findIndex((q) => q.taskId === taskId)
    if (idx >= 0) this.queue.splice(idx, 1)
    const handle = this.running.get(taskId)
    const reason = typeof options === 'string' ? options : options?.reason
    const cancellation = {
      source: 'user',
      code: 'USER_CANCELLED',
      reason: notificationSummary(reason, '用户主动取消任务'),
      at: nowIso(),
    }
    if (handle) {
      handle.cancelled = true
      handle.cancelReason = cancellation
      try { handle.controller.abort() } catch {}
      try { if (handle.child?.pid) process.kill(-handle.child.pid, 'SIGKILL') } catch {}
      try { handle.child?.kill('SIGKILL') } catch {}
    }
    const next = this._save(userId, {
      ...task,
      status: 'cancelled',
      cancellation,
      cancelReason: cancellation.reason,
      error: { code: cancellation.code, message: cancellation.reason },
      finishedAt: nowIso(),
    })
    this._emit(userId, 'subagent.task.updated', { task: this._present(next) })
    this._notify(userId, next)
    return this._present(next)
  }

  async review(userId, taskId, args = {}) {
    const task = this._read(userId, taskId)
    if (!task) throw subagentErr('SUBAGENT_NOT_FOUND', '子代理任务不存在')
    const verdict = String(args.verdict || '').toLowerCase()
    if (!['pass', 'reject'].includes(verdict)) throw subagentErr('SUBAGENT_BAD_REQUEST', 'verdict 必须是 pass 或 reject')
    if (['queued', 'running'].includes(task.status)) throw subagentErr('SUBAGENT_BUSY', '子代理还在执行，等完成后再验收')
    const feedback = String(args.feedback || '')
    const reviewed = await this._applyReview(userId, task, { verdict, feedback, auto: !!args.auto })
    return this._present(reviewed)
  }

  async _applyReview(userId, task, { verdict, feedback = '', auto = false, pump = true } = {}) {
    let next = { ...task, review: { verdict, feedback, auto: !!auto, at: nowIso() } }
    if (verdict === 'reject') {
      if ((task.attempts || 0) < (task.maxAttempts || 2)) {
        next = {
          ...next,
          status: 'queued',
          error: null,
          postProcessing: false,
          finishedAt: null,
          brief: { ...next.brief, reviewNotes: [...(next.brief?.reviewNotes || []), feedback || '未通过验收'] },
        }
        this._save(userId, next)
        this.queue.push({ userId, taskId: task.taskId })
        this._emit(userId, 'subagent.task.updated', { task: this._present(next) })
        if (pump) this._pump()
        return this._read(userId, task.taskId) || next
      }
      next = {
        ...next,
        status: 'failed',
        error: { code: 'SUBAGENT_REVIEW_REJECTED', message: '验收未通过且达到返工上限' },
        postProcessing: false,
        finishedAt: nowIso(),
      }
      next = this._save(userId, next)
      this._emit(userId, 'subagent.task.updated', { task: this._present(next) })
      this._notify(userId, next)
      return next
    }
    next = this._save(userId, next)
    const cfg = this.resolveConfig(task.profile)
    if (cfg.autoMerge) next = await this._autoMerge(userId, next)
    this._emit(userId, 'subagent.task.updated', { task: this._present(next) })
    return next
  }

  /** 完成通知：写会话时间线和 delivery 队列（App 通知），带 scheduler.flush 在线推送 */
  _notify(userId, task) {
    try {
      if (!TERMINAL_STATUSES.has(task?.status)) return
      const outcome = buildTerminalOutcome(task)
      if (!outcome) return
      const current = this._read(userId, task.taskId) || task
      const persistedOutcome = current.outcome || buildTerminalOutcome(current) || outcome
      const normalized = current.outcome ? current : this._save(userId, { ...current, outcome: persistedOutcome })
      const cfg = this.resolveConfig(task.profile)
      if (cfg.notify === false || !this.deliveryStore) return
      const content = formatOutcomeMessage(persistedOutcome)

      // 终态可能从多个收尾路径触发（取消竞态、自动验收异常等），持久标记和
      // SessionStore 的 messageId 幂等共同保证同一终态只写一条聊天消息和一条 delivery。
      const notificationKey = `${normalized.status}:${persistedOutcome.reason.code}`
      if (normalized.subagentNotification?.key === notificationKey) return
      this._save(userId, {
        ...normalized,
        outcome: persistedOutcome,
        subagentNotification: { key: notificationKey, at: nowIso(), status: normalized.status, outcome: persistedOutcome },
      })

      // 事件驱动钩子（SubagentAutopilot）：auto-evolve 自动续派 / 额度停机 / 失败唤醒。
      // 同一终态只触发一次（上面的 notificationKey 幂等）；异步执行，不阻塞收尾。
      if (this.onTerminal) {
        try {
          Promise.resolve(this.onTerminal(userId, { ...normalized, outcome: persistedOutcome })).catch((err) => {
            this._log(userId, task.taskId, { type: 'terminal_hook_failed', error: String(err?.message || err).slice(0, 200) })
          })
        } catch (err) {
          this._log(userId, task.taskId, { type: 'terminal_hook_failed', error: String(err?.message || err).slice(0, 200) })
        }
      }

      let message = null
      try {
        if (this.sessionStore?.append) {
          const sessionId = this.sessionStore.getCurrentId?.(userId) || 'default'
          message = this.sessionStore.append(userId, sessionId, {
            type: 'assistant',
            role: 'assistant',
            text: content,
            messageId: `subagent:${task.taskId}:${notificationKey}`,
            meta: { subagentTaskId: task.taskId, status: normalized.status, outcome: persistedOutcome },
          })
          this._emit(userId, 'assistant.message', { message })
        }
      } catch (err) {
        this._log(userId, task.taskId, { type: 'conversation_notify_failed', error: String(err?.message || err).slice(0, 200) })
      }
      this.deliveryStore.enqueue(userId, { kind: 'subagent-result', content, meta: { taskId: task.taskId, status: normalized.status, outcome: persistedOutcome } })
      if (this.flush) { try { this.flush(userId) } catch {} }
    } catch (err) {
      this._log(userId, task.taskId, { type: 'notify_failed', error: String(err?.message || err).slice(0, 200) })
    }
  }

  /** 验收通过后把子代理分支合并回目标仓库当前分支（本地合并，不 push） */
  async _autoMerge(userId, task) {
    if (task.merge?.merged) return task
    const repo = task.workspace?.repo
    const branch = task.workspace?.branch
    if (!repo || !branch) return task
    const lockKey = path.resolve(repo)
    return this._withMergeLock(lockKey, async () => {
      let target = String(task.workspace?.targetBranch || '').trim()
      try {
        target = target || String((await execFileAsync('git', ['-C', repo, 'symbolic-ref', '--short', 'HEAD'], { timeout: 15000 })).stdout || '').trim()
        const dirty = String((await execFileAsync('git', ['-C', repo, 'status', '--porcelain'], { timeout: 15000 })).stdout || '').trim()
        if (dirty) throw new Error('目标仓库工作区不干净，未自动合并')

        // main 可能在子代理执行期间前进；先把子代理分支对齐当前目标分支，
        // 再合并，确保落后的分支不会把旧版本带回主线。
        await execFileAsync('git', ['-c', 'user.name=Polaris Subagent', '-c', 'user.email=subagent@local', '-C', task.workspace.worktree, 'rebase', target], { timeout: 60000 })
        await execFileAsync('git', [
          '-c', 'user.name=Polaris Subagent', '-c', 'user.email=subagent@local',
          '-C', repo, 'merge', '--no-ff', branch, '-m', `merge ${branch}: ${String(task.brief?.goal || '').slice(0, 60).replace(/\s+/g, ' ')}`,
        ], { timeout: 60000 })
        const commit = String((await execFileAsync('git', ['-C', repo, 'rev-parse', '--short', 'HEAD'], { timeout: 15000 })).stdout || '').trim()
        task = this._save(userId, { ...task, merge: { merged: true, into: target, commit, aligned: true, at: nowIso() } })
        this._log(userId, task.taskId, { type: 'auto_merged', into: target, commit, aligned: true })
        return task
      } catch (err) {
        const detail = String(err?.stderr || err?.message || err).trim().slice(0, 500)
        let conflictFiles = []
        try {
          conflictFiles = String((await execFileAsync('git', ['-C', task.workspace.worktree, 'diff', '--name-only', '--diff-filter=U'], { timeout: 15000 })).stdout || '')
            .split('\n').map((f) => f.trim()).filter(Boolean)
        } catch {}
        try { await execFileAsync('git', ['-C', repo, 'merge', '--abort'], { timeout: 15000 }) } catch {}
        try { await execFileAsync('git', ['-C', task.workspace.worktree, 'rebase', '--abort'], { timeout: 15000 }) } catch {}
        const conflict = conflictFiles.length > 0 || /conflict|merge|rebase/i.test(detail)
        const feedback = [
          `自动合并前已尝试将 ${branch} 对齐 ${target || 'main'}，${conflict ? '发生冲突' : '未完成'}`,
          conflictFiles.length ? `冲突文件：${conflictFiles.join(', ')}` : '',
          detail ? `git 信息：${detail}` : '',
          '请在当前 worktree 解决冲突并重新提交，之后会重新验收并合并。',
        ].filter(Boolean).join('；')
        const failed = this._save(userId, {
          ...task,
          merge: { merged: false, into: target, recoverable: true, conflict, conflictFiles, error: feedback, at: nowIso() },
        })
        this._log(userId, task.taskId, { type: conflict ? 'auto_merge_conflict' : 'auto_merge_failed', error: feedback, conflictFiles })
        return this._queueMergeRework(userId, failed, feedback)
      }
    })
  }

  async _withMergeLock(repo, fn) {
    const previous = this.mergeLocks.get(repo) || Promise.resolve()
    let release
    const current = new Promise((resolve) => { release = resolve })
    this.mergeLocks.set(repo, current)
    await previous
    try { return await fn() } finally {
      release()
      if (this.mergeLocks.get(repo) === current) this.mergeLocks.delete(repo)
    }
  }

  _queueMergeRework(userId, task, feedback) {
    if ((task.attempts || 0) < (task.maxAttempts || 2)) {
      const next = this._save(userId, {
        ...task,
        status: 'queued',
        error: null,
        postProcessing: false,
        finishedAt: null,
        review: { verdict: 'reject', feedback, auto: true, at: nowIso() },
        brief: { ...task.brief, reviewNotes: [...(task.brief?.reviewNotes || []), feedback] },
      })
      this._emit(userId, 'subagent.task.updated', { task: this._present(next) })
      // 自动验收收尾仍在当前执行槽时，交给 _runTask.finally() 再泵队列，
      // 避免同一 task 在旧 handle 尚未释放前被重复启动；手动 review 则立即泵队列。
      if (!this.running.has(task.taskId)) this._pump()
      return next
    }
    const failed = this._save(userId, {
      ...task,
      status: 'failed',
      error: { code: 'SUBAGENT_MERGE_FAILED', message: feedback },
      postProcessing: false,
      finishedAt: nowIso(),
    })
    this._emit(userId, 'subagent.task.updated', { task: this._present(failed) })
    this._notify(userId, failed)
    return failed
  }

  _cleanupStateFile() {
    return path.join(this.dataDir, 'subagent-cleanup.json')
  }

  _localDateInfo(now = new Date()) {
    const tz = this.config?.scheduler?.timezone || 'Asia/Shanghai'
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
      }).formatToParts(now)
      const get = (t) => parts.find((p) => p.type === t)?.value || ''
      return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) }
    } catch {
      return { date: now.toISOString().slice(0, 10), hour: now.getHours() }
    }
  }

  /** 每天 cleanupHour 点后执行一次 worktree 清理（已结束任务的工作区目录，分支保留） */
  async _maybeDailyCleanup(now = new Date()) {
    const cfg = this.resolveConfig()
    const { date, hour } = this._localDateInfo(now)
    if (hour < cfg.cleanupHour) return { skipped: true, reason: 'not-yet' }
    const state = readJson(this._cleanupStateFile(), null) || {}
    if (state.lastDate === date) return { skipped: true, reason: 'done-today' }
    const result = await this.cleanupWorktrees()
    writeJson(this._cleanupStateFile(), { lastDate: date, at: nowIso(), ...result })
    this.logger?.log?.(`[subagent] daily worktree cleanup: removed=${result.removed} failed=${result.failed} pruned=${result.pruned}`)
    return result
  }

  async cleanupWorktrees() {
    const usersRoot = path.join(this.dataDir, 'users')
    const summary = { removed: 0, failed: 0, pruned: 0 }
    if (!fs.existsSync(usersRoot)) return summary
    for (const entry of fs.readdirSync(usersRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const userId = entry.name
      const dir = path.join(usersRoot, userId, 'subagents')
      if (!fs.existsSync(dir)) continue
      const repos = new Set()
      for (const f of fs.readdirSync(dir).filter((name) => name.endsWith('.json'))) {
        const file = path.join(dir, f)
        const task = readJson(file, null)
        if (!task || !task.workspace?.worktree) continue
        if (['queued', 'running'].includes(task.status) || task.postProcessing) continue
        if (task.worktreeCleanedAt) continue
        const wt = task.workspace.worktree
        const repo = task.workspace.repo || ''
        if (repo) repos.add(repo)
        try {
          if (!fs.existsSync(wt)) {
            // 目录已经不在了：只记一笔，稍后 prune
          } else if (repo && fs.existsSync(repo)) {
            try {
              await execFileAsync('git', ['-C', repo, 'worktree', 'remove', '--force', wt], { timeout: 30000 })
            } catch {
              fs.rmSync(wt, { recursive: true, force: true })
            }
          } else {
            fs.rmSync(wt, { recursive: true, force: true })
          }
          if (!fs.existsSync(wt)) {
            if (fs.existsSync(wt) === false) summary.removed++
            writeJson(file, { ...task, worktreeCleanedAt: nowIso() })
          }
        } catch (err) {
          summary.failed++
          try { this._log(userId, task.taskId, { type: 'cleanup_failed', error: String(err?.message || err).slice(0, 200) }) } catch {}
        }
      }
      for (const repo of repos) {
        try {
          await execFileAsync('git', ['-C', repo, 'worktree', 'prune'], { timeout: 20000 })
          summary.pruned++
        } catch {}
      }
    }
    return summary
  }

  /** 服务停止（drain / 退出）：取消队列并中断执行中的子代理，并记录系统取消原因 */
  stop(reason = '服务停止或部署重启，任务被系统取消') {
    if (this.cleanupTimer) { clearInterval(this.cleanupTimer); this.cleanupTimer = null }
    if (this.cleanupBootTimer) { clearTimeout(this.cleanupBootTimer); this.cleanupBootTimer = null }
    const cancellation = {
      source: 'system',
      code: 'SYSTEM_CANCELLED',
      reason: notificationSummary(reason, '服务停止或部署重启，任务被系统取消'),
      at: nowIso(),
    }
    const queued = this.queue.splice(0)
    for (const item of queued) {
      const task = this._read(item.userId, item.taskId)
      if (!task || !['queued', 'running'].includes(task.status)) continue
      const next = this._save(item.userId, {
        ...task,
        status: 'cancelled',
        cancellation,
        cancelReason: cancellation.reason,
        error: { code: cancellation.code, message: cancellation.reason },
        finishedAt: nowIso(),
      })
      this._emit(item.userId, 'subagent.task.updated', { task: this._present(next) })
      this._notify(item.userId, next)
    }
    for (const handle of this.running.values()) {
      handle.cancelReason = cancellation
      handle.cancelled = true
      try { handle.controller.abort() } catch {}
      try { if (handle.child?.pid) process.kill(-handle.child.pid, 'SIGKILL') } catch {}
      try { handle.child?.kill('SIGKILL') } catch {}
      const task = this._read(handle.taskId)
      if (task && ['queued', 'running'].includes(task.status)) {
        const next = this._save(task.userId, {
          ...task,
          status: 'cancelled',
          cancellation,
          cancelReason: cancellation.reason,
          error: { code: cancellation.code, message: cancellation.reason },
          finishedAt: nowIso(),
        })
        this._emit(task.userId, 'subagent.task.updated', { task: this._present(next) })
        this._notify(task.userId, next)
      }
    }
    // 处理 stop 与 _pump/dispatch 的微小竞态：即使 handle 尚未登记，也要把已落盘的活动任务标为系统取消。
    const usersRoot = path.join(this.dataDir, 'users')
    try {
      for (const userEntry of fs.readdirSync(usersRoot, { withFileTypes: true })) {
        if (!userEntry.isDirectory()) continue
        const dir = path.join(usersRoot, userEntry.name, 'subagents')
        if (!fs.existsSync(dir)) continue
        for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.json'))) {
          const task = readJson(path.join(dir, file), null)
          if (!task || !['queued', 'running'].includes(task.status)) continue
          const next = this._save(userEntry.name, {
            ...task,
            status: 'cancelled',
            cancellation,
            cancelReason: cancellation.reason,
            error: { code: cancellation.code, message: cancellation.reason },
            finishedAt: nowIso(),
          })
          this._emit(userEntry.name, 'subagent.task.updated', { task: this._present(next) })
          this._notify(userEntry.name, next)
        }
      }
    } catch (err) {
      this.logger?.warn?.('[subagent] stop cancellation sweep failed', err?.message || err)
    }
  }

  /** 启动每日清理定时器（每天 cleanupHour 点后清一次已结束任务的 worktree） */
  start() {
    if (this.cleanupTimer) return
    const run = () => { this._maybeDailyCleanup().catch((err) => { try { this.logger?.warn?.('[subagent] cleanup failed', err?.message || err) } catch {} }) }
    this.cleanupTimer = setInterval(run, 5 * 60 * 1000)
    this.cleanupTimer.unref?.()
    this.cleanupBootTimer = setTimeout(run, 10 * 1000)
    this.cleanupBootTimer.unref?.()
  }

  // ── 执行 ────────────────────────────────────────────────────────────────
  _pump() {
    const max = this.resolveConfig().maxConcurrent
    while (this.running.size < max && this.queue.length) {
      const item = this.queue.shift()
      const task = this._read(item.userId, item.taskId)
      if (!task || task.status !== 'queued') continue
      const handle = { userId: item.userId, taskId: item.taskId, controller: new AbortController(), child: null, cancelled: false, timedOut: false }
      this.running.set(item.taskId, handle)
      this._runTask(item.userId, item.taskId, handle)
        .catch((err) => { try { this.logger?.error?.('[subagent] run failed', err) } catch {} })
        .finally(() => {
          if (this.running.get(item.taskId) === handle) this.running.delete(item.taskId)
          this._pump()
        })
    }
  }

  async _runTask(userId, taskId, handle) {
    let task = this._read(userId, taskId)
    if (!task || task.status !== 'queued') return
    task = this._save(userId, {
      ...task,
      status: 'running',
      startedAt: nowIso(),
      finishedAt: null,
      error: null,
      attempts: (task.attempts || 0) + 1,
    })
    this._emit(userId, 'subagent.task.updated', { task: this._present(task) })
    this._log(userId, taskId, { type: 'start', attempt: task.attempts })
    try {
      const cfg = this.resolveConfig(task.profile)
      if (!cfg.enabled) throw subagentErr('SUBAGENT_DISABLED', '子代理未启用')
      if (cfg.executor === 'api') {
        if (!cfg.baseUrl || !cfg.model || !cfg.apiKey) {
          throw subagentErr('SUBAGENT_NOT_CONFIGURED', `子代理未配置（需要 subagent.baseUrl / subagent.model 和环境变量 ${cfg.apiKeyEnv}）`)
        }
        if (!this.fetchImpl) throw subagentErr('SUBAGENT_NOT_CONFIGURED', '当前运行环境没有 fetch')
      }
      if (!task.workspace) {
        task = this._save(userId, { ...task, workspace: await this._prepareWorkspace(userId, task) })
      }
      task = await this._alignWorkspace(userId, task)
      const loop = cfg.executor === 'codex'
        ? await this._codexLoop(task, cfg, handle)
        : await this._agentLoop(task, cfg, handle)
      const gitInfo = await this._finalizeWorkspace(userId, task)
      task = this._save(userId, {
        ...task,
        status: 'completed',
        result: { summary: loop.summary, ...gitInfo, toolCalls: loop.toolCalls, usage: loop.usage },
        error: null,
        postProcessing: true,
        finishedAt: nowIso(),
      })
      this._log(userId, taskId, { type: 'completed', summary: String(loop.summary || '').slice(0, 500) })
      this._emit(userId, 'subagent.task.updated', { task: this._present(task) })
      await this._afterComplete(userId, task, cfg)
    } catch (err) {
      const aborted = handle.cancelled || err?.name === 'AbortError'
      const quota = err?.code === 'SUBAGENT_QUOTA'
      const status = aborted ? 'cancelled' : quota ? 'quota_exhausted' : 'failed'
      const prior = this._read(userId, taskId)
      const cancellation = aborted
        ? (handle.cancelReason || prior?.cancellation || {
          source: 'system',
          code: 'SYSTEM_CANCELLED',
          reason: '任务被系统取消',
          at: nowIso(),
        })
        : null
      task = this._save(userId, {
        ...task,
        ...(prior?.cancellation ? { cancellation: prior.cancellation } : {}),
        status,
        error: {
          code: err?.code || (aborted ? cancellation.code : 'SUBAGENT_FAILED'),
          message: aborted ? cancellation.reason : String(err?.message || err),
          quotaExhausted: quota,
        },
        ...(cancellation ? { cancellation } : {}),
        ...(cancellation ? { cancelReason: cancellation.reason } : {}),
        finishedAt: nowIso(),
      })
      this._log(userId, taskId, { type: status, error: { code: task.error.code, message: task.error.message } })
      this._emit(userId, 'subagent.task.updated', { task: this._present(task) })
      this._notify(userId, task)
    }
  }

  /** 完成任务后的自动化：自动验收 → 通过自动合并 → 通知；reject 自动返工（走 _applyReview 的返工队列） */
  async _afterComplete(userId, task, cfg) {
    let current = task
    // Reviewer-role tasks are terminal inputs to the review flow; never recursively review/merge them.
    if (cfg.role === 'reviewer' || task.role === 'reviewer') {
      current = this._save(userId, { ...current, postProcessing: false })
      this._emit(userId, 'subagent.task.updated', { task: this._present(current) })
      this._notify(userId, current)
      return
    }
    try {
      if (cfg.autoReview) {
        const verdict = await this._autoReview(userId, current, cfg)
        if (verdict && verdict.verdict) {
          current = { ...current, autoReview: { ok: true, attempts: verdict.attempts || 1, profile: verdict.profile || '', at: nowIso() } }
          this._log(userId, current.taskId, { type: 'auto_review', verdict: verdict.verdict, attempts: verdict.attempts || 1, feedback: String(verdict.feedback || '').slice(0, 300) })
          current = await this._applyReview(userId, current, { verdict: verdict.verdict, feedback: verdict.feedback || '', auto: true, pump: false })
          if (current.status === 'queued' || current.status === 'running') return
          current = this._save(userId, { ...current, postProcessing: false })
          this._emit(userId, 'subagent.task.updated', { task: this._present(current) })
          this._notify(userId, current)
          return
        }
        if (verdict && verdict.failed) {
          current = { ...current, autoReview: { ok: false, attempts: verdict.attempts || 1, error: verdict.error || '', at: nowIso() } }
          this._log(userId, current.taskId, { type: 'auto_review_failed', error: String(verdict.error || '').slice(0, 300) })
        }
      }
      current = this._save(userId, { ...current, postProcessing: false })
      this._emit(userId, 'subagent.task.updated', { task: this._present(current) })
      this._notify(userId, current)
    } catch (err) {
      this._log(userId, task.taskId, { type: 'after_complete_failed', error: String(err?.message || err).slice(0, 300) })
      try {
        current = this._save(userId, { ...current, postProcessing: false })
        this._notify(userId, current)
      } catch {}
    }
  }

  /** 自动验收：程序化检查先行，再委派到独立 reviewer-role profile。 */
  async _autoReview(userId, task, cfg) {
    const evidence = await this._programmaticReview(task)
    if (!evidence.ok) {
      const feedback = `程序化测试失败：${evidence.summary}`
      this._log(userId, task.taskId, { type: 'auto_review_tests_failed', feedback })
      return { verdict: 'reject', feedback, attempts: 0 }
    }
    const profiles = this.config.subagent?.profiles || {}
    const reviewerProfile = cfg.reviewerProfile
      || Object.keys(profiles).find((name) => String(profiles[name]?.role || '').toLowerCase() === 'reviewer')
      || 'reviewer'
    const reviewerCfg = reviewerProfile && this.hasProfile(reviewerProfile) ? this.resolveConfig(reviewerProfile) : null
    const reviewerReady = !!(reviewerCfg && reviewerCfg.role === 'reviewer'
      && !(reviewerCfg.executor === 'api' && (!reviewerCfg.baseUrl || !reviewerCfg.model || !reviewerCfg.apiKey || !this.fetchImpl)))
    const diff = await this._workspaceDiff(task)
    const b = task.brief || {}
    const lines = [
      '你是独立审核代理。请先检查当前工作区 diff，再自行运行相关测试，并对照任务书和验收标准给出结论。',
      '只在发现明确违反目标、验收标准或明显缺陷时 reject；结论必须为 JSON：{"verdict":"pass|reject","feedback":"简短理由"}。',
      '',
      `目标：${b.goal}`,
      ...(b.acceptance?.length ? ['验收标准：', ...b.acceptance.map((a) => `- ${a}`)] : []),
      `补充上下文：${String(b.context || '')}`,
      `工作区路径：${task.workspace?.worktree || ''}`,
      `base commit：${task.workspace?.baseCommit || ''}`,
      `子代理总结：${String(task.result?.summary || '')}`,
      `改动文件：${(task.result?.changedFiles || []).join(', ') || '（无）'}`,
      `本次 commit：\n${evidence.commits || '（无 commit 信息）'}`,
      `程序化测试（真实退出码与输出）：\n${evidence.output}`,
      `diffStat：\n${String(task.result?.diffStat || '')}`,
      '完整 diff（按文件分块，含每文件变更摘要；每个文件块均为完整内容）：', formatReviewDiffEvidence(diff),
    ]
    if (!reviewerReady) {
      // 未配置独立 reviewer 档位时的通用回退：用任务自身模型做一次文字复核（老行为），不让验收直接卡死
      this._log(userId, task.taskId, { type: 'reviewer_profile_missing_fallback', reviewerProfile })
      return await this._inlineModelReview(userId, task, cfg, lines)
    }
    const reviewTask = {
      ...task,
      taskId: `${task.taskId}-review`,
      profile: reviewerProfile,
      role: 'reviewer',
      reviewPrompt: lines.join('\n'),
    }
    this._log(userId, task.taskId, { type: 'reviewer_dispatched', profile: reviewerProfile, role: reviewerCfg.role })
    try {
      const handle = { controller: new AbortController(), cancelled: false, child: null }
      const loop = reviewerCfg.executor === 'codex'
        ? await this._codexLoop(reviewTask, reviewerCfg, handle)
        : await this._agentLoop(reviewTask, reviewerCfg, handle)
      const parsed = parseReviewerVerdict(loop.summary)
      if (parsed) return { ...parsed, attempts: 1, profile: reviewerProfile }
      return { failed: true, attempts: 1, error: `审核代理返回无法解析：${String(loop.summary || '').slice(0, 250)}` }
    } catch (err) {
      return { failed: true, attempts: 1, error: String(err?.message || err).slice(0, 300) }
    }
  }

  /** 模型内联复核（未配置独立 reviewer 档位时的回退；与老实现一致） */
  async _inlineModelReview(userId, task, cfg, lines) {
    if (!cfg.baseUrl || !cfg.model || !cfg.apiKey || !this.fetchImpl) {
      return { failed: true, attempts: 0, error: '审核代理未配置，且任务模型未配置完整' }
    }
    const handle = { controller: new AbortController(), cancelled: false }
    let lastErr = ''
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const data = await this._chat(cfg, {
          model: cfg.model,
          messages: [
            { role: 'system', content: '你是 Polaris 的代码验收助手。程序化测试已通过，请结合完整材料复核；只在发现明确问题时 reject，不确定时 pass 并提示人工关注。严格只输出符合 JSON schema 的对象。' },
            { role: 'user', content: lines.join('\n') },
          ],
          response_format: { type: 'json_object' },
          temperature: 0,
        }, handle)
        const text = String(data?.choices?.[0]?.message?.content || '')
        const parsed = parseReviewerVerdict(text)
        if (parsed) return { ...parsed, attempts: attempt, profile: '' }
        lastErr = `验收模型返回无法解析：${text.slice(0, 150)}`
      } catch (err) {
        lastErr = String(err?.message || err).slice(0, 300)
      }
      this._log(userId, task.taskId, { type: attempt < 2 ? 'inline_review_retry' : 'inline_review_failed', attempt, error: lastErr })
    }
    return { failed: true, attempts: 2, error: lastErr }
  }

  async _workspaceDiff(task) {
    const wt = task.workspace?.worktree
    const base = task.workspace?.baseCommit
    if (!wt) return ''
    try {
      const args = ['-C', wt, 'diff']
      if (base) args.push(`${base}..HEAD`)
      else args.push('HEAD~1..HEAD')
      const { stdout } = await execFileAsync('git', args, { timeout: 20000, maxBuffer: 4 * 1024 * 1024 })
      return String(stdout || '')
    } catch { return '' }
  }

  async _programmaticReview(task) {
    const wt = task.workspace?.worktree
    if (!wt) return { ok: false, summary: 'worktree 不存在', output: 'worktree 不存在', commits: '' }
    const base = task.workspace?.baseCommit || 'HEAD~1'
    const run = async (label, command, args) => {
      try {
        const result = await execFileAsync(command, args, { cwd: wt, timeout: 120000, maxBuffer: 2 * 1024 * 1024 })
        return { label, code: 0, text: `${result.stdout || ''}${result.stderr || ''}` }
      } catch (err) {
        return { label, code: Number.isInteger(err.code) ? err.code : (err.killed ? 'timeout' : 1), text: `${err.stdout || ''}${err.stderr || err.message || err}` }
      }
    }
    let changed = task.result?.changedFiles || []
    if (!changed.length) {
      try { changed = String((await execFileAsync('git', ['-C', wt, 'diff', '--name-only', `${base}..HEAD`])).stdout || '').split('\n').filter(Boolean) } catch {}
    }
    let commits = ''
    try { commits = String((await execFileAsync('git', ['-C', wt, 'log', '--format=%h %s', `${base}..HEAD`])).stdout || '').trim() } catch {}
    const checks = []
    for (const file of changed.filter((f) => f.endsWith('.mjs'))) checks.push(await run(`node --check ${file}`, 'node', ['--check', path.resolve(wt, file)]))
    const scriptsDir = path.join(wt, 'scripts')
    let scripts = []
    try { scripts = fs.readdirSync(scriptsDir).filter((f) => /^smoke.*\.mjs$/i.test(f)) } catch {}
    const explicit = String(task.brief?.testCommand || '') || [task.brief?.goal, task.brief?.context, ...(task.brief?.acceptance || [])].join('\n').match(/(?:npm\s+run\s+[^\s,;]+|node\s+scripts\/[^\s,;]+\.mjs)/i)?.[0] || ''
    const selected = new Set()
    if (explicit) selected.add(explicit)
    for (const file of changed) {
      const baseName = path.basename(file).replace(/\.mjs$/i, '').toLowerCase()
      for (const script of scripts) {
        const normalized = script.toLowerCase()
        if (normalized === `smoke-${baseName}.mjs` || normalized === `smoke-${baseName.replace(/^smoke-/, '')}.mjs`) selected.add(`node scripts/${script}`)
      }
    }
    // Explicit task references to a smoke script are also recognized.
    const briefText = [task.brief?.goal, task.brief?.context, ...(task.brief?.acceptance || [])].join('\n')
    for (const script of scripts) if (briefText.includes(script)) selected.add(`node scripts/${script}`)
    for (const command of selected) {
      let result
      if (/^npm\s+run\s+[\w:-]+$/.test(command)) result = await run(command, 'npm', ['run', command.replace(/^npm\s+run\s+/, '')])
      else if (/^node\s+scripts\/[\w./-]+\.mjs$/.test(command)) result = await run(command, 'node', [path.resolve(wt, command.replace(/^node\s+/, ''))])
      else result = await run(command, 'bash', ['-lc', command])
      checks.push(result)
    }
    const output = checks.length ? checks.map((c) => `[${c.label}] exit=${c.code}\n${c.text}`).join('\n') : '未发现适用的 node --check 或 smoke 脚本；无程序化测试命令。'
    const failed = checks.filter((c) => c.code !== 0)
    return { ok: failed.length === 0, output, commits, summary: failed.map((c) => `${c.label} exit=${c.code}: ${c.text.replace(/\s+/g, ' ').slice(0, 400)}`).join('; ') }
  }

  async _prepareWorkspace(userId, task) {
    const repo = path.resolve(task.brief.workdir)
    let top = ''
    try {
      const { stdout } = await execFileAsync('git', ['-C', repo, 'rev-parse', '--show-toplevel'], { timeout: 15000 })
      top = String(stdout || '').trim()
    } catch {
      throw subagentErr('SUBAGENT_NOT_GIT', `workdir 不是 git 仓库：${repo}`)
    }
    if (!top) throw subagentErr('SUBAGENT_NOT_GIT', `workdir 不是 git 仓库：${repo}`)
    let targetBranch = ''
    try {
      targetBranch = String((await execFileAsync('git', ['-C', top, 'symbolic-ref', '--short', 'HEAD'], { timeout: 15000 })).stdout || '').trim()
    } catch {}
    const branch = `subagent/${task.taskId}`
    const worktree = path.join(this._dir(userId), 'worktrees', task.taskId)
    ensureDir(path.dirname(worktree))
    try {
      await execFileAsync('git', ['-C', top, 'worktree', 'add', '-b', branch, worktree, 'HEAD'], { timeout: 60000 })
    } catch (err) {
      const detail = String(err?.stderr || err?.message || err).slice(0, 400)
      throw subagentErr('SUBAGENT_WORKTREE_FAILED', `创建工作区失败：${detail}`)
    }
    let baseCommit = ''
    try {
      baseCommit = String((await execFileAsync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { timeout: 15000 })).stdout || '').trim()
    } catch {}
    this._log(userId, task.taskId, { type: 'worktree', repo: top, branch, worktree, baseCommit, targetBranch })
    return { repo: top, branch, worktree, baseCommit, targetBranch }
  }

  async _alignWorkspace(userId, task) {
    const workspace = task.workspace
    if (!workspace?.worktree || !workspace?.repo) return task
    let target = String(workspace.targetBranch || '').trim()
    if (!target) {
      try { target = String((await execFileAsync('git', ['-C', workspace.repo, 'symbolic-ref', '--short', 'HEAD'], { timeout: 15000 })).stdout || '').trim() } catch {}
    }
    if (!target) return task
    try {
      await execFileAsync('git', ['-c', 'user.name=Polaris Subagent', '-c', 'user.email=subagent@local', '-C', workspace.worktree, 'rebase', target], { timeout: 60000 })
      if (workspace.targetBranch !== target) {
        task = this._save(userId, { ...task, workspace: { ...workspace, targetBranch } })
      }
      return task
    } catch (err) {
      const detail = String(err?.stderr || err?.message || err).trim().slice(0, 400)
      let files = []
      try {
        files = String((await execFileAsync('git', ['-C', workspace.worktree, 'diff', '--name-only', '--diff-filter=U'], { timeout: 15000 })).stdout || '')
          .split('\n').map((f) => f.trim()).filter(Boolean)
      } catch {}
      try { await execFileAsync('git', ['-C', workspace.worktree, 'rebase', '--abort'], { timeout: 15000 }) } catch {}
      const feedback = [`任务开始时尝试对齐 ${target} 发生冲突`, files.length ? `冲突文件：${files.join(', ')}` : '', detail ? `git 信息：${detail}` : '', '请在当前 worktree 解决后再提交。']
        .filter(Boolean).join('；')
      this._log(userId, task.taskId, { type: 'workspace_rebase_conflict', target, files, error: detail })
      return this._save(userId, { ...task, workspace: { ...workspace, targetBranch: target }, brief: { ...task.brief, reviewNotes: [...(task.brief?.reviewNotes || []), feedback] } })
    }
  }

  async _finalizeWorkspace(userId, task) {
    const wt = task.workspace.worktree
    const base = task.workspace.baseCommit || ''
    let statusOut = ''
    try {
      statusOut = String((await execFileAsync('git', ['-C', wt, 'status', '--porcelain'], { timeout: 15000 })).stdout || '').trim()
    } catch {}
    if (statusOut) {
      try {
        await execFileAsync('git', ['-C', wt, 'add', '-A'], { timeout: 30000 })
        await execFileAsync('git', [
          '-c', 'user.name=Polaris Subagent', '-c', 'user.email=subagent@local',
          '-C', wt, 'commit', '-m', `subagent: ${task.brief.goal.slice(0, 60).replace(/\s+/g, ' ')}`,
        ], { timeout: 30000 })
      } catch (err) {
        this._log(userId, task.taskId, { type: 'commit_failed', error: String(err?.message || err).slice(0, 300) })
      }
    }
    let commit = null
    let diffStat = ''
    let changedFiles = []
    try {
      const headFull = String((await execFileAsync('git', ['-C', wt, 'rev-parse', 'HEAD'], { timeout: 15000 })).stdout || '').trim()
      if (base && headFull && base !== headFull) {
        commit = headFull.slice(0, 7)
        diffStat = String((await execFileAsync('git', ['-C', wt, 'diff', '--stat', `${base}..${headFull}`], { timeout: 15000 })).stdout || '').trim().slice(0, 2000)
        changedFiles = String((await execFileAsync('git', ['-C', wt, 'diff', '--name-only', `${base}..${headFull}`], { timeout: 15000 })).stdout || '')
          .split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 100)
      } else if (statusOut) {
        changedFiles = statusOut.split('\n').map((l) => l.slice(3).trim()).filter(Boolean).slice(0, 100)
      }
    } catch (err) {
      this._log(userId, task.taskId, { type: 'diff_failed', error: String(err?.message || err).slice(0, 300) })
    }
    return { branch: task.workspace.branch, worktree: wt, commit, diffStat, changedFiles }
  }

  _profileFile(userId, profile) {
    const dir = path.join(this._dir(userId), 'profiles')
    ensureDir(dir)
    const safe = String(profile || 'default').replace(/[^a-zA-Z0-9_-]/g, '_')
    return path.join(dir, `${safe}.json`)
  }

  _readProfileState(userId, profile) {
    return readJson(this._profileFile(userId, profile), null) || {}
  }

  _saveProfileState(userId, profile, patch) {
    const next = { ...this._readProfileState(userId, profile), ...patch, updatedAt: nowIso() }
    writeJson(this._profileFile(userId, profile), next)
    return next
  }

  _buildBriefText(task) {
    const b = task.brief || {}
    const lines = ['## 任务书', `目标：${b.goal}`]
    if (b.acceptance?.length) lines.push('验收标准：', ...b.acceptance.map((a) => `- ${a}`))
    if (b.context) lines.push('补充上下文：', String(b.context).slice(0, 4000))
    if (b.reviewNotes?.length) lines.push('上次验收未通过，反馈：', ...b.reviewNotes.map((n) => `- ${n}`))
    lines.push(`工作区：当前目录（独立 git worktree，分支 ${task.workspace?.branch || ''}）`)
    return lines.join('\n')
  }

  _buildCodexPrompt(task) {
    if (task.role === 'reviewer') return [
      '你是 Polaris 的独立代码审核代理。只审核，不修改文件，不提交代码。',
      '请查看当前 worktree 的 diff，按任务书判断，并自行运行相关测试；最终只输出 JSON：{"verdict":"pass|reject","feedback":"简短理由"}。',
      '', task.reviewPrompt || '',
    ].join('\n')
    return [
      '你是 Polaris 的代码子代理，请按下面的任务书在当前工作区完成代码修改。',
      '要求：只改任务范围内需要的文件；不要改动 .env、凭证、密钥；完成后给出简短总结（改了什么、涉及哪些文件、有没有未完成项）。',
      '',
      this._buildBriefText(task),
    ].join('\n')
  }

  /**
   * Codex CLI 执行体（常驻待命）：每个 profile 保留一个 Codex 线程（thread_id），
   * 第一个任务用 `codex exec` 起线程，后续任务用 `codex exec resume --all <thread> -` 复用同一子代理上下文；
   * 每个任务仍在自己的 git worktree 里执行（cwd = worktree），任务书走 stdin，结果从 -o 文件读。
   * 注意：codex exec resume 会沿用线程最初记录的 cwd（且不支持 -C），换 worktree 后旧目录已不存在，
   * 沙箱找不到路径会把改动写到别处；因此 worktree 变了就丢弃旧线程，重新起线程。
   */
  async _codexLoop(task, cfg, handle) {
    const profile = task.profile || 'default'
    const currentWt = String(task.workspace?.worktree || '')
    let state = this._readProfileState(task.userId, profile)
    if (state.threadId) {
      const idleMs = Math.max(1, Number(cfg.threadIdleMinutes) || 120) * 60000
      const lastAt = Date.parse(state.updatedAt || state.at || '') || 0
      if (lastAt && Date.now() - lastAt >= idleMs) {
        this._log(task.userId, task.taskId, { type: 'codex_thread_idle_refresh', threadId: String(state.threadId), idleMinutes: Math.round(idleMs / 60000) })
        try { fs.rmSync(this._profileFile(task.userId, profile), { force: true }) } catch {}
        state = {}
      }
    }
    if (state.threadId && String(state.worktree || '') !== currentWt) {
      this._log(task.userId, task.taskId, {
        type: 'codex_thread_worktree_reset',
        threadId: String(state.threadId),
        from: String(state.worktree || ''),
        to: currentWt,
      })
      try { fs.rmSync(this._profileFile(task.userId, profile), { force: true }) } catch {}
      state = {}
    }
    const threadId = state.threadId ? String(state.threadId) : ''
    if (threadId) {
      try {
        return await this._runCodexOnce(task, cfg, handle, threadId)
      } catch (err) {
        if (err?.code === 'SUBAGENT_CODEX_SESSION_LOST') {
          this._log(task.userId, task.taskId, { type: 'codex_thread_reset', threadId, reason: String(err?.message || '').slice(0, 200) })
          try { fs.rmSync(this._profileFile(task.userId, profile), { force: true }) } catch {}
          return await this._runCodexOnce(task, cfg, handle, '')
        }
        throw err
      }
    }
    return await this._runCodexOnce(task, cfg, handle, '')
  }

  _runCodexOnce(task, cfg, handle, threadId = '') {
    return new Promise((resolve, reject) => {
      const wt = task.workspace.worktree
      const profile = task.profile || 'default'
      const outFile = path.join(this._dir(task.userId), `${task.taskId}.codex.out`)
      try { fs.rmSync(outFile, { force: true }) } catch {}
      // 子代理需要在隔离 worktree 内跑本地 smoke 和 git 子进程；workspace-write 沙箱会阻止
      // 监听端口和启动子进程。resume 自身不声明 -s，因此把同样的档位放在 exec 层。
      // 模型与推理强度按档位配置传给 codex（不依赖全局 config.toml 的默认模型）
      const modelArgs = cfg.model ? ['-m', cfg.model] : []
      const effortArgs = cfg.reasoningEffort ? ['--effort', cfg.reasoningEffort] : []
      const args = threadId
        ? ['exec', '-s', 'danger-full-access', ...modelArgs, ...effortArgs, 'resume', '--skip-git-repo-check', '--all', '--json', '-o', outFile, threadId, '-']
        : ['exec', '--skip-git-repo-check', '-C', wt, '-s', 'danger-full-access', ...modelArgs, ...effortArgs, '--json', '-o', outFile, '-']
      let child
      try {
        child = spawn(cfg.codexBin, args, {
          cwd: wt,
          env: { ...process.env, ...(this.env || {}) },
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
        })
      } catch (err) {
        reject(subagentErr('SUBAGENT_CODEX_FAILED', `启动 Codex CLI 失败：${String(err?.message || err)}`))
        return
      }
      handle.child = child
      let stdoutBuf = ''
      let stderrBuf = ''
      let settled = false
      let timer = null
      let newThreadId = ''
      const finish = (err, value) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        try { if (handle.child === child) handle.child = null } catch {}
        if (err) reject(err)
        else resolve(value)
      }
      const killChild = () => {
        try { if (child.pid) process.kill(-child.pid, 'SIGKILL') } catch {}
        try { child.kill('SIGKILL') } catch {}
      }
      timer = setTimeout(() => {
        handle.timedOut = true
        killChild()
      }, Math.max(5000, Number(cfg.timeoutMs) || 1800000))
      timer.unref?.()

      let errorTail = ''
      const onLine = (line) => {
        const text = line.trim()
        if (!text) return
        try {
          const ev = JSON.parse(text)
          const t = String(ev?.type || ev?.msg?.type || '')
          if (t === 'thread.started' && ev.thread_id) newThreadId = String(ev.thread_id)
          // --json 模式下 Codex 的错误（含额度/鉴权失败）走 stdout 的 {"type":"error","message":…} 事件；
          // 不记下来退出时就成了空尾巴，识别不出额度耗尽。这里保留一段错误尾巴。
          if (t === 'error' || t === 'turn.failed') {
            const message = String(ev?.message || ev?.error?.message || '').trim()
            if (message) errorTail = `${errorTail}\n${message}`.slice(-4000)
          }
          const itemType = String(ev?.item?.type || '')
          if (ev?.type === 'item.completed' && /command_execution|mcp_tool_call|file_change/i.test(itemType)) {
            handle.toolCalls = (handle.toolCalls || 0) + 1
          } else if (/command_execution|tool_call|function_call|mcp_tool_call/i.test(t)) {
            handle.toolCalls = (handle.toolCalls || 0) + 1
          }
          const usage = ev?.usage || ev?.turn?.usage
          if (usage) handle.codexUsage = usage
        } catch {
          errorTail = `${errorTail}\n${text}`.slice(-4000)
        }
      }
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8')
        let idx
        while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
          onLine(stdoutBuf.slice(0, idx))
          stdoutBuf = stdoutBuf.slice(idx + 1)
        }
      })
      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8')
        if (stderrBuf.length > 20000) stderrBuf = stderrBuf.slice(-20000)
      })
      child.on('error', (err) => {
        finish(subagentErr('SUBAGENT_CODEX_FAILED', `Codex CLI 启动失败：${String(err?.message || err)}`))
      })
      child.on('close', (code, signal) => {
        if (stdoutBuf.trim()) onLine(stdoutBuf)
        const combined = `${stderrBuf}\n${errorTail}\n${stdoutBuf}`.slice(-8000)
        this._log(task.userId, task.taskId, { type: 'codex_exit', code, signal, thread: threadId ? 'resume' : 'new', tail: combined.slice(0, 800) })
        if (handle.cancelled) { finish(subagentErr('CANCELLED', '任务已取消')); return }
        if (handle.timedOut) { finish(subagentErr('SUBAGENT_TIMEOUT', `子代理超时（${Math.round(cfg.timeoutMs / 60000)} 分钟）`)); return }
        if (code !== 0) {
          if (isQuotaResponse(code, combined)) {
            finish(subagentErr('SUBAGENT_QUOTA', `子代理额度/鉴权不可用（codex exit ${code}）：${combined.slice(0, 200)}`))
            return
          }
          if (threadId && /(session|thread|conversation).*(not found|does not exist|unknown|invalid)|no such (session|thread)|failed to (resume|load)/i.test(combined)) {
            finish(subagentErr('SUBAGENT_CODEX_SESSION_LOST', `恢复子代理线程失败：${combined.slice(0, 200)}`))
            return
          }
          finish(subagentErr('SUBAGENT_CODEX_FAILED', `Codex CLI 退出码 ${code}${signal ? ` (${signal})` : ''}：${combined.slice(0, 300)}`))
          return
        }
        // 常驻线程：记录/更新 thread_id
        const keepThread = newThreadId || threadId
        if (keepThread) {
          try {
            this._saveProfileState(task.userId, profile, {
              threadId: keepThread,
              lastTaskId: task.taskId,
              worktree: task.workspace?.worktree || '',
            })
          } catch {}
        }
        let summary = ''
        try { summary = fs.readFileSync(outFile, 'utf8').trim() } catch {}
        if (!summary) summary = 'Codex CLI 完成（exit 0）'
        const u = handle.codexUsage || {}
        finish(null, {
          summary: summary.slice(0, 4000),
          toolCalls: handle.toolCalls || 0,
          usage: {
            promptTokens: Number(u.input_tokens || u.prompt_tokens || 0),
            completionTokens: Number(u.output_tokens || u.completion_tokens || 0),
            totalTokens: Number(u.total_tokens || 0),
          },
        })
      })

      try {
        child.stdin.write(this._buildCodexPrompt(task))
        child.stdin.end()
      } catch {}
    })
  }

  async _agentLoop(task, cfg, handle) {
    const messages = [
      { role: 'system', content: task.role === 'reviewer'
        ? '你是 Polaris 的独立代码审核代理。检查 diff 并自行运行相关测试；不得修改文件。最终只输出 JSON：{"verdict":"pass|reject","feedback":"简短理由"}。'
        : SUBAGENT_SYSTEM_PROMPT },
      { role: 'user', content: task.role === 'reviewer' ? task.reviewPrompt : this._buildBriefText(task) },
    ]
    let toolCalls = 0
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    let summary = ''
    let lastText = ''
    const deadline = Date.now() + Number(cfg.timeoutMs)

    for (let step = 0; step < cfg.maxToolCalls; step++) {
      if (handle.cancelled) throw subagentErr('CANCELLED', '任务已取消')
      if (Date.now() > deadline) throw subagentErr('SUBAGENT_TIMEOUT', `子代理超时（${Math.round(cfg.timeoutMs / 60000)} 分钟）`)
      const data = await this._chat(cfg, {
        model: cfg.model,
        messages,
        tools: SUBAGENT_TOOLS,
        tool_choice: 'auto',
        temperature: 0.2,
      }, handle)
      if (data.usage) {
        usage.promptTokens += Number(data.usage.prompt_tokens) || 0
        usage.completionTokens += Number(data.usage.completion_tokens) || 0
        usage.totalTokens += Number(data.usage.total_tokens) || 0
      }
      const msg = data.choices?.[0]?.message || {}
      const text = typeof msg.content === 'string' ? msg.content : ''
      if (text) lastText = text
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
      if (!calls.length) {
        summary = text || lastText
        break
      }
      messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: calls })
      for (const call of calls) {
        if (handle.cancelled) throw subagentErr('CANCELLED', '任务已取消')
        toolCalls++
        const name = call.function?.name || ''
        let args = {}
        try { args = JSON.parse(call.function?.arguments || '{}') } catch {}
        let output
        try {
          output = await this._execTool(task, name, args, handle)
        } catch (err) {
          output = `ERROR: ${String(err?.message || err)}`
        }
        this._log(task.userId, task.taskId, {
          type: 'tool',
          name,
          args: JSON.stringify(args).slice(0, 300),
          result: String(output).slice(0, 800),
        })
        messages.push({ role: 'tool', tool_call_id: call.id, content: String(output).slice(0, MAX_TOOL_RESULT) })
      }
    }
    if (!summary) summary = lastText
    return { summary: String(summary || '').slice(0, 4000), toolCalls, usage }
  }

  async _chat(cfg, body, handle) {
    const url = `${cfg.baseUrl}/chat/completions`
    const timeout = setTimeout(() => { try { handle.controller.abort() } catch {} }, Math.max(1000, Number(cfg.timeoutMs) || 1800000))
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(body),
        signal: handle.controller.signal,
      })
      const text = await res.text()
      if (!res.ok) {
        if (isQuotaResponse(res.status, text)) {
          throw subagentErr('SUBAGENT_QUOTA', `子代理额度/鉴权不可用（HTTP ${res.status}）：${text.slice(0, 200)}`)
        }
        throw subagentErr('SUBAGENT_API_ERROR', `子代理 API 错误（HTTP ${res.status}）：${text.slice(0, 300)}`)
      }
      let data
      try { data = JSON.parse(text) } catch { throw subagentErr('SUBAGENT_API_ERROR', '子代理 API 返回非 JSON') }
      if (data?.error) {
        const em = String(data.error.message || JSON.stringify(data.error))
        if (isQuotaResponse(200, em)) throw subagentErr('SUBAGENT_QUOTA', `子代理额度/鉴权不可用：${em.slice(0, 200)}`)
        throw subagentErr('SUBAGENT_API_ERROR', `子代理 API 错误：${em.slice(0, 300)}`)
      }
      return data
    } catch (err) {
      if (err?.name === 'AbortError') {
        if (handle.cancelled) throw subagentErr('CANCELLED', '任务已取消')
        throw subagentErr('SUBAGENT_TIMEOUT', '子代理请求超时')
      }
      throw err
    } finally {
      clearTimeout(timeout)
    }
  }

  async _execTool(task, name, args = {}, handle = null) {
    const wt = task.workspace.worktree
    const blocked = (rel) => PROTECTED_PATTERN.test(String(rel || '').replace(/\\/g, '/'))
    switch (name) {
      case 'list_files': {
        const dir = resolveInside(wt, args.path || '.')
        const entries = []
        const walk = (d, depth) => {
          if (depth < 0 || entries.length > 200) return
          for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
            if (ent.name === '.git' || ent.name === 'node_modules') continue
            const p = path.join(d, ent.name)
            const rel = path.relative(wt, p)
            if (ent.isDirectory()) {
              entries.push(`${rel}/`)
              walk(p, depth - 1)
            } else {
              entries.push(rel)
            }
            if (entries.length > 200) return
          }
        }
        walk(dir, 3)
        return entries.join('\n') || '（空目录）'
      }
      case 'read_file': {
        if (blocked(args.path)) return 'ERROR: 受保护文件禁止读取'
        const p = resolveInside(wt, args.path)
        const st = fs.statSync(p)
        if (!st.isFile()) return 'ERROR: 不是文件'
        const text = fs.readFileSync(p, 'utf8')
        return text.length > MAX_READ_CHARS ? text.slice(0, MAX_READ_CHARS) + `\n…[截断，共 ${text.length} 字]` : text
      }
      case 'write_file': {
        if (task.role === 'reviewer') return 'ERROR: reviewer role is read-only'
        if (blocked(args.path)) return 'ERROR: 受保护文件禁止写入'
        const p = resolveInside(wt, args.path)
        fs.mkdirSync(path.dirname(p), { recursive: true })
        const content = String(args.content ?? '')
        fs.writeFileSync(p, content)
        return `已写入 ${args.path}（${content.length} 字）`
      }
      case 'edit_file': {
        if (task.role === 'reviewer') return 'ERROR: reviewer role is read-only'
        if (blocked(args.path)) return 'ERROR: 受保护文件禁止修改'
        const p = resolveInside(wt, args.path)
        const text = fs.readFileSync(p, 'utf8')
        const oldStr = String(args.old ?? '')
        if (!oldStr) return 'ERROR: old 不能为空'
        if (!text.includes(oldStr)) return 'ERROR: 找不到要替换的原文'
        fs.writeFileSync(p, text.replace(oldStr, String(args.new ?? '')))
        return `已修改 ${args.path}`
      }
      case 'run_command': {
        const cmd = String(args.command || args.cmd || '').trim()
        if (!cmd) return 'ERROR: 命令为空'
        if (/(^|\s)(sudo|shutdown|reboot|poweroff|mkfs)(\s|$)|rm\s+-rf\s+(\/|~|\$HOME)|git\s+push|\b(curl|wget)\b/i.test(cmd)) {
          return 'ERROR: 该命令不允许'
        }
        const timeoutMs = Math.min(MAX_CMD_TIMEOUT_MS, Number(args.timeoutMs) || MAX_CMD_TIMEOUT_MS)
        const { err, stdout, stderr } = await runBash(cmd, wt, timeoutMs, handle)
        if (!err) {
          return `exit=0\n${stdout.slice(-8000)}${stderr ? '\n[stderr]\n' + stderr.slice(-2000) : ''}`
        }
        return `exit=${err?.code ?? 'error'}\n${stdout.slice(-8000)}${stderr ? '\n[stderr]\n' + stderr.slice(-2000) : ''}${err?.killed ? '\n（超时被杀）' : ''}`
      }
      default:
        return `ERROR: 未知工具 ${name}`
    }
  }
}

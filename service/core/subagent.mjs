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
const PROTECTED_PATTERN = /(^|\/)(\.env(\..*)?|credentials?\.json|id_rsa|id_ed25519|.*\.pem|.*\.key)$/i

function nowIso() { return new Date().toISOString() }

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
  constructor({ config, dataDir, events = null, logger = console, env = process.env, fetchImpl = null }) {
    this.config = config || {}
    this.dataDir = dataDir
    this.events = events
    this.logger = logger || console
    this.env = env
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null)
    this.queue = []
    this.running = new Map()
  }

  resolveConfig() {
    const sc = this.config.subagent || {}
    const env = this.env || {}
    const baseUrl = String(sc.baseUrl || env.SUBAGENT_BASE_URL || '').trim().replace(/\/+$/, '')
    const model = String(sc.model || env.SUBAGENT_MODEL || '').trim()
    const apiKeyEnv = String(sc.apiKeyEnv || 'SUBAGENT_API_KEY')
    const apiKey = String(env[apiKeyEnv] || sc.apiKey || '').trim()
    return {
      enabled: sc.enabled !== false,
      baseUrl,
      model,
      apiKeyEnv,
      apiKey,
      maxConcurrent: Math.max(1, Number(sc.maxConcurrent) || 2),
      timeoutMs: Math.max(5000, Number(sc.timeoutMs) || 1800000),
      maxToolCalls: Math.max(1, Math.min(Number(sc.maxToolCalls) || MAX_TOOL_CALLS_DEFAULT, 200)),
      executor: String(sc.executor || 'codex').toLowerCase() === 'api' ? 'api' : 'codex',
      codexBin: String(sc.codexBin || env.SUBAGENT_CODEX_BIN || 'codex'),
    }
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

  _save(userId, task) {
    const next = { ...task, updatedAt: nowIso() }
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
    return {
      taskId: task.taskId,
      status: task.status,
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
      next: task.status === 'completed'
        ? '用 subagent.review 验收'
        : task.status === 'quota_exhausted'
          ? '子代理没额度/不可用，退化为自己做'
          : task.status === 'queued' || task.status === 'running'
            ? '任务执行中，可用 subagent.status 查进度'
            : undefined,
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

    const task = {
      taskId: newId('sub'),
      userId,
      kind: 'code',
      status: 'queued',
      brief: {
        goal,
        workdir: resolved,
        acceptance: Array.isArray(args.acceptance) ? args.acceptance.map(String).filter(Boolean) : [],
        context: String(args.context || ''),
      },
      workspace: null,
      attempts: 0,
      maxAttempts: 2,
      result: null,
      error: null,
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
    while (waitMs > 0 && task && ['queued', 'running'].includes(task.status) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
      task = this._read(userId, taskId)
    }
    return task
  }

  status(userId, taskId) {
    if (!taskId) return this.list(userId)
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

  cancel(userId, taskId) {
    const task = this._read(userId, taskId)
    if (!task) throw subagentErr('SUBAGENT_NOT_FOUND', '子代理任务不存在')
    if (!['queued', 'running'].includes(task.status)) return this._present(task)
    const idx = this.queue.findIndex((q) => q.taskId === taskId)
    if (idx >= 0) this.queue.splice(idx, 1)
    const handle = this.running.get(taskId)
    if (handle) {
      handle.cancelled = true
      try { handle.controller.abort() } catch {}
      try { if (handle.child?.pid) process.kill(-handle.child.pid, 'SIGKILL') } catch {}
      try { handle.child?.kill('SIGKILL') } catch {}
    }
    const next = this._save(userId, {
      ...task,
      status: 'cancelled',
      error: { code: 'CANCELLED', message: '任务已取消' },
      finishedAt: nowIso(),
    })
    this._emit(userId, 'subagent.task.updated', { task: this._present(next) })
    return this._present(next)
  }

  review(userId, taskId, args = {}) {
    const task = this._read(userId, taskId)
    if (!task) throw subagentErr('SUBAGENT_NOT_FOUND', '子代理任务不存在')
    const verdict = String(args.verdict || '').toLowerCase()
    if (!['pass', 'reject'].includes(verdict)) throw subagentErr('SUBAGENT_BAD_REQUEST', 'verdict 必须是 pass 或 reject')
    if (['queued', 'running'].includes(task.status)) throw subagentErr('SUBAGENT_BUSY', '子代理还在执行，等完成后再验收')
    const feedback = String(args.feedback || '')

    let next = { ...task, review: { verdict, feedback, at: nowIso() } }
    if (verdict === 'reject') {
      if ((task.attempts || 0) < (task.maxAttempts || 2)) {
        next = {
          ...next,
          status: 'queued',
          error: null,
          finishedAt: null,
          brief: { ...next.brief, reviewNotes: [...(next.brief?.reviewNotes || []), feedback || '未通过验收'] },
        }
        this._save(userId, next)
        this.queue.push({ userId, taskId })
        this._emit(userId, 'subagent.task.updated', { task: this._present(next) })
        this._pump()
        return this._present(this._read(userId, taskId))
      }
      next = {
        ...next,
        status: 'failed',
        error: { code: 'SUBAGENT_REVIEW_REJECTED', message: '验收未通过且达到返工上限' },
        finishedAt: nowIso(),
      }
    }
    next = this._save(userId, next)
    this._emit(userId, 'subagent.task.updated', { task: this._present(next) })
    return this._present(next)
  }

  /** 服务停止（drain / 退出）：取消队列并中断执行中的子代理 */
  stop() {
    this.queue.length = 0
    for (const handle of this.running.values()) {
      handle.cancelled = true
      try { handle.controller.abort() } catch {}
      try { if (handle.child?.pid) process.kill(-handle.child.pid, 'SIGKILL') } catch {}
      try { handle.child?.kill('SIGKILL') } catch {}
    }
  }

  // ── 执行 ────────────────────────────────────────────────────────────────
  _pump() {
    const max = this.resolveConfig().maxConcurrent
    while (this.running.size < max && this.queue.length) {
      const item = this.queue.shift()
      const task = this._read(item.userId, item.taskId)
      if (!task || task.status !== 'queued') continue
      const handle = { controller: new AbortController(), child: null, cancelled: false, timedOut: false }
      this.running.set(item.taskId, handle)
      this._runTask(item.userId, item.taskId, handle)
        .catch((err) => { try { this.logger?.error?.('[subagent] run failed', err) } catch {} })
        .finally(() => {
          this.running.delete(item.taskId)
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
      const cfg = this.resolveConfig()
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
      const loop = cfg.executor === 'codex'
        ? await this._codexLoop(task, cfg, handle)
        : await this._agentLoop(task, cfg, handle)
      const gitInfo = await this._finalizeWorkspace(userId, task)
      task = this._save(userId, {
        ...task,
        status: 'completed',
        result: { summary: loop.summary, ...gitInfo, toolCalls: loop.toolCalls, usage: loop.usage },
        error: null,
        finishedAt: nowIso(),
      })
      this._log(userId, taskId, { type: 'completed', summary: String(loop.summary || '').slice(0, 500) })
      this._emit(userId, 'subagent.task.updated', { task: this._present(task) })
    } catch (err) {
      const aborted = handle.cancelled || err?.name === 'AbortError'
      const quota = err?.code === 'SUBAGENT_QUOTA'
      const status = aborted ? 'cancelled' : quota ? 'quota_exhausted' : 'failed'
      task = this._save(userId, {
        ...task,
        status,
        error: {
          code: err?.code || (aborted ? 'CANCELLED' : 'SUBAGENT_FAILED'),
          message: String(err?.message || err),
          quotaExhausted: quota,
        },
        finishedAt: nowIso(),
      })
      this._log(userId, taskId, { type: status, error: { code: task.error.code, message: task.error.message } })
      this._emit(userId, 'subagent.task.updated', { task: this._present(task) })
    }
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
    this._log(userId, task.taskId, { type: 'worktree', repo: top, branch, worktree, baseCommit })
    return { repo: top, branch, worktree, baseCommit }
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
    return [
      '你是 Polaris 的代码子代理，请按下面的任务书在当前工作区完成代码修改。',
      '要求：只改任务范围内需要的文件；不要改动 .env、凭证、密钥；完成后给出简短总结（改了什么、涉及哪些文件、有没有未完成项）。',
      '',
      this._buildBriefText(task),
    ].join('\n')
  }

  /** Codex CLI 执行体：按任务在 worktree 里拉起 `codex exec`，任务书走 stdin，结果从 -o 文件读 */
  _codexLoop(task, cfg, handle) {
    return new Promise((resolve, reject) => {
      const wt = task.workspace.worktree
      const outFile = path.join(this._dir(task.userId), `${task.taskId}.codex.out`)
      try { fs.rmSync(outFile, { force: true }) } catch {}
      const args = ['exec', '--skip-git-repo-check', '-C', wt, '-s', 'workspace-write', '--json', '-o', outFile, '-']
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

      const onLine = (line) => {
        const text = line.trim()
        if (!text) return
        try {
          const ev = JSON.parse(text)
          const t = String(ev?.type || ev?.msg?.type || '')
          if (/command_execution|tool_call|function_call|mcp_tool_call/i.test(t)) handle.toolCalls = (handle.toolCalls || 0) + 1
          const usage = ev?.usage || ev?.turn?.usage
          if (usage) handle.codexUsage = usage
        } catch {}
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
        const combined = `${stderrBuf}\n${stdoutBuf}`.slice(-8000)
        this._log(task.userId, task.taskId, { type: 'codex_exit', code, signal, tail: combined.slice(0, 800) })
        if (handle.cancelled) { finish(subagentErr('CANCELLED', '任务已取消')); return }
        if (handle.timedOut) { finish(subagentErr('SUBAGENT_TIMEOUT', `子代理超时（${Math.round(cfg.timeoutMs / 60000)} 分钟）`)); return }
        if (code !== 0) {
          if (isQuotaResponse(code, combined)) {
            finish(subagentErr('SUBAGENT_QUOTA', `子代理额度/鉴权不可用（codex exit ${code}）：${combined.slice(0, 200)}`))
            return
          }
          finish(subagentErr('SUBAGENT_CODEX_FAILED', `Codex CLI 退出码 ${code}${signal ? ` (${signal})` : ''}：${combined.slice(0, 300)}`))
          return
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
      { role: 'system', content: SUBAGENT_SYSTEM_PROMPT },
      { role: 'user', content: this._buildBriefText(task) },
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
        if (blocked(args.path)) return 'ERROR: 受保护文件禁止写入'
        const p = resolveInside(wt, args.path)
        fs.mkdirSync(path.dirname(p), { recursive: true })
        const content = String(args.content ?? '')
        fs.writeFileSync(p, content)
        return `已写入 ${args.path}（${content.length} 字）`
      }
      case 'edit_file': {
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

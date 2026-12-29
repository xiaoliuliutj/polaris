/**
 * PC 代码 worker daemon（manager 的代码部分）
 *
 * 负责：任务队列 / 3 个 codex 并发槽 / 功能组串行 / writeSet 锁 / 占位问题 / Epic 编排 /
 *       codex 回合调用与自动 commit / tester 独立验收 / 合并队列（rebase + 冲突整合 + merge --no-ff）/
 *       打断（taskkill /T /F）/ 合并 / 推送指令 / 心跳 / 快照 / 状态落盘。
 *
 * 通过 tianji 设备 WS 与云端 CodeBridge 通信：统一信封 { v:1, id, type, ts, payload }。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { newId } from '../../shared/ids.mjs'
import { CodeStore, readJson, writeJson } from './store.mjs'
import { GitOps, ConflictError, GitError } from './git-ops.mjs'
import { CodexRunner, killTree } from './codex-runner.mjs'
import { ManagerAgent, ComputerUseAgent, slugifyTopic } from './manager.mjs'
import { loadGuidelines, extractJson, validatePlan, validateEpicPlan, buildPlannerPrompt, buildEpicPlannerPrompt, buildDevPrompt, buildTesterPrompt, buildEpicReviewPrompt, buildConflictPrompt, buildQueryPrompt } from './prompts.mjs'

const HOT_FILES = ['service/index.mjs', 'package.json', 'package-lock.json', 'docs/ROADMAP.md', 'docs/IMPLEMENTATION.md', 'docs/CODE-MAP.md', 'README.md']
const FORBIDDEN_PATH = /(^|\/)(\.env(\..*)?|credentials?\.json|id_rsa|id_ed25519|.*\.pem|.*\.key)$/i
const EPIC_OK = new Set(['done', 'ready', 'merged'])
const EPIC_ACTIVE = new Set(['triaging', 'planning', 'running', 'verifying', 'waiting_user'])

class CancelledError extends Error {
  constructor(message = '任务已取消') { super(message); this.name = 'CancelledError' }
}

function nowIso() { return new Date().toISOString() }

export function loadWorkerConfig({ env = process.env } = {}) {
  const candidates = []
  if (env.POLARIS_CODE_CONFIG) candidates.push(path.resolve(env.POLARIS_CODE_CONFIG))
  candidates.push(path.join(os.homedir(), '.polaris', 'code-worker.json'))
  candidates.push(path.join(path.dirname(process.execPath), '..', 'polaris-pc', 'config.json'))
  candidates.push('E:/polaris-pc/config.json')
  let raw = null
  let file = null
  for (const f of candidates) {
    const obj = readJson(f, null)
    if (obj && typeof obj === 'object') { raw = obj; file = f; break }
  }
  if (!raw) return null
  const cfg = {
    file,
    repoDir: raw.repoDir || 'E:/polaris',
    worktreesDir: raw.worktreesDir || path.join(path.dirname(raw.repoDir || 'E:/polaris'), 'polaris-wt'),
    stateDir: raw.stateDir || path.join(path.dirname(file), 'data-pc'),
    logDir: raw.logDir || path.join(path.dirname(file), 'logs'),
    maxCodex: Number(raw.maxCodex) > 0 ? Number(raw.maxCodex) : 3,
    codex: { bin: raw.codex?.bin || 'codex', timeouts: raw.codex?.timeouts || {} },
    toolchain: {
      androidHome: raw.toolchain?.androidHome || '',
      javaHome: raw.toolchain?.javaHome || '',
      gradleHome: raw.toolchain?.gradleHome || '',
    },
    epicTimeoutMs: Number(raw.epicTimeoutMs) > 0 ? Number(raw.epicTimeoutMs) : 60 * 60000,
    watchdogMs: Number(raw.watchdogMs) > 0 ? Number(raw.watchdogMs) : 60000,
    providerRetryAttempts: Number(raw.providerRetryAttempts) > 0 ? Number(raw.providerRetryAttempts) : 2,
    providerRetryDelayMs: raw.providerRetryDelayMs !== undefined && Number(raw.providerRetryDelayMs) >= 0 && Number.isFinite(Number(raw.providerRetryDelayMs)) ? Number(raw.providerRetryDelayMs) : 3000,
    model: (() => {
      const model = raw.model && typeof raw.model === 'object' ? raw.model : {}
      return { ...model, reasoningEffort: typeof model.reasoningEffort === 'string' && model.reasoningEffort.trim() ? model.reasoningEffort : 'high' }
    })(),
    manager: { idleMs: Number(raw.manager?.idleMs) > 0 ? Number(raw.manager.idleMs) : 1800000 },
    computerUse: { idleMs: Number(raw.computerUse?.idleMs) > 0 ? Number(raw.computerUse.idleMs) : 1800000, maxTurns: Number(raw.computerUse?.maxTurns) || 30, timeoutMs: Number(raw.computerUse?.timeoutMs) || 600000 },
    agentIdleMs: Number(raw.agentIdleMs) > 0 ? Number(raw.agentIdleMs) : 3 * 3600 * 1000,
    checks: { nodeCheck: raw.checks?.nodeCheck !== false, extraCommands: Array.isArray(raw.checks?.extraCommands) ? raw.checks.extraCommands : [] },
    version: raw.version || '0.3.1',
  }
  return cfg
}

export class CodeDaemon {
  constructor({ config, send, log = console }) {
    this.config = config
    this.sendRaw = typeof send === 'function' ? send : () => {}
    this.log = log
    this.store = new CodeStore(config.stateDir)
    this.git = new GitOps({ repoDir: config.repoDir, worktreesDir: config.worktreesDir, log })
    this.runner = new CodexRunner({ bin: config.codex?.bin || 'codex', timeouts: config.codex?.timeouts || {}, log, toolchain: config.toolchain || {}, model: config.model || {} })
    this.manager = new ManagerAgent({ config, log })
    this.computerUse = new ComputerUseAgent({ config, log })
    this.maxCodex = Math.max(1, Number(config.maxCodex) || 3)
    this.activeCodex = 0
    this.slotWaiters = []
    this.running = new Map() // taskId -> ctx
    this.waitingQuestions = new Map() // questionId -> { resolve, taskId }
    this.locks = new Map() // path -> taskId
    this.remoteDeployedCommit = null
    this.commandInFlight = new Map()
    this.started = false
    this._pumpScheduled = false
    this._timers = []
    this._restoreOnBoot()
  }

  _restoreOnBoot() {
    for (const task of this.store.listTasks()) {
      if (['triaging', 'planning', 'running', 'verifying'].includes(task.status)) {
        task.status = 'cancelled'
        task.cancelled = true
        task.cancelReason = 'PC worker 重启，运行中的任务已中断'
        task.updatedAt = nowIso()
        task.resultSent = true
        task.resultCard = { taskId: task.taskId, kind: task.kind, status: 'cancelled', summary: task.cancelReason, retryable: true }
        this.store.saveTask(task)
      }
    }
    for (const epic of this.store.listEpics()) {
      if (['planning', 'contract', 'running', 'integrating'].includes(epic.status)) {
        epic.status = 'paused'
        epic.updatedAt = nowIso()
        this.store.saveEpic(epic)
      }
    }
    for (const a of Object.values(this.store.agents)) {
      if (a.status === 'busy' || a.currentTaskId) { a.status = 'idle'; a.currentTaskId = null; this.store.saveAgents() }
    }
  }

  start() {
    if (this.started) return
    this.started = true
    this._timers.push(setInterval(() => { try { this.sendHeartbeat() } catch {} }, 30000))
    this._timers.push(setInterval(() => { try { this._archiveIdleAgents() } catch {} }, 10 * 60000))
    this._timers.push(setInterval(() => { try { this._watchdog() } catch {} }, this.config.watchdogMs || 60000))
    for (const t of this._timers) t.unref?.()
    this._pump()
  }

  stop() {
    this.started = false
    for (const t of this._timers) clearInterval(t)
    this._timers = []
    for (const ctx of this.running.values()) {
      try { ctx.abort.abort(); if (ctx.codexRunKey) this.runner.kill(ctx.codexRunKey) } catch {}
    }
    try { this.manager.dispose() } catch {}
    try { this.computerUse.dispose() } catch {}
  }

  /* ---------------- 与云端通信 ---------------- */

  _send(type, payload) {
    const msg = { v: 1, id: newId('pc'), type, ts: Date.now(), payload }
    try { this.sendRaw(msg) } catch {}
  }

  onConnected() {
    this.sendSnapshot()
    this.sendHeartbeat()
    this._pump()
  }

  handleMessage(msg) {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('code.')) return false
    const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : msg
    try {
      switch (msg.type) {
        case 'code.task.request': this._onTaskRequest(payload); break
        case 'code.command': this._onCommand(payload).catch((err) => this.log?.error?.('[code-daemon] command error', err?.message || err)); break
        case 'code.answer': this._onAnswer(payload); break
        case 'code.snapshot.request': this.sendSnapshot(); break
        case 'code.heartbeat.ack': if (payload.deployedCommit) this.remoteDeployedCommit = payload.deployedCommit; break
        default: return false
      }
    } catch (err) {
      this.log?.error?.('[code-daemon] handle message error', msg.type, err?.message || err)
    }
    return true
  }

  sendHeartbeat() {
    let repoHead = null, originMain = null, dirty = false
    try {
      repoHead = this.git.revParse('HEAD', { cwd: this.git.repoDir })
      originMain = this.git.revParse('origin/main', { cwd: this.git.repoDir })
      dirty = this.git.isDirty(this.git.repoDir)
    } catch {}
    this._send('code.heartbeat', {
      repoHead, originMain, dirty,
      deployedCommit: this.remoteDeployedCommit,
      activeCodex: this.runner.activeCount,
      queueLen: this.store.listTasks().filter((t) => t.status === 'queued').length,
      freeMem: Math.round(os.freemem() / 1048576),
      managerStatus: this.manager.status,
      computerUseStatus: this.computerUse.status,
      version: this.config.version || '0.3.1',
    })
  }

  sendSnapshot() {
    const agents = {}
    for (const a of this.store.listAgents()) {
      agents[a.agentId] = { agentId: a.agentId, topic: a.topic, modules: a.modules || [], status: a.status, currentTaskId: a.currentTaskId || null, lastActiveAt: a.lastActiveAt, notes: String(a.notes || '').slice(0, 500) }
    }
    const tasks = {}
    for (const t of this.store.listTasks()) {
      tasks[t.taskId] = { taskId: t.taskId, kind: t.kind, status: t.status, agentId: t.agentId || null, epicId: t.epicId || null, source: t.source, requirement: String(t.requirement || '').slice(0, 200), commit: t.commit || null, branch: t.branch || null, updatedAt: t.updatedAt, resultCard: t.resultCard || null, subtask: !!t.parentTaskId }
    }
    const epics = {}
    for (const e of this.store.listEpics()) {
      epics[e.epicId] = { epicId: e.epicId, title: e.title, goal: String(e.goal || '').slice(0, 300), status: e.status, branch: e.branch, subtaskIds: e.subtaskIds || [], updateAt: e.updatedAt }
    }
    const questions = {}
    for (const q of Object.values(this.store.questions)) {
      if (q.status === 'pending') questions[q.questionId] = q
    }
    this._send('code.snapshot', {
      agents,
      tasks,
      epics,
      questions,
      queue: this.store.listTasks().filter((t) => t.status === 'queued').map((t) => t.taskId),
      locks: Object.fromEntries(this.locks),
      deployedCommit: this.remoteDeployedCommit,
      recentResults: this.store.listTasks().filter((t) => t.resultCard).slice(-10).map((t) => ({ taskId: t.taskId, kind: t.kind, status: t.status, summary: String(t.resultCard.summary || '').slice(0, 200), commit: t.commit || t.resultCard.commit || null })),
      heartbeat: { activeCodex: this.runner.activeCount, queueLen: this.store.listTasks().filter((t) => t.status === 'queued').length, managerStatus: this.manager.status, computerUseStatus: this.computerUse.status },
    })
  }

  /* ---------------- 事件 / 结果 ---------------- */

  _emitEvent(task, event, data = {}) {
    task.seq = (task.seq || 0) + 1
    const entry = { seq: task.seq, ts: Date.now(), event, data }
    this.store.appendEvent(task.taskId, entry)
    this._send('code.task.event', {
      taskId: task.taskId, epicId: task.epicId || null, agentId: task.agentId || null,
      seq: entry.seq, ts: entry.ts, event, data,
    })
  }

  _setStatus(task, status, extra = {}) {
    task.status = status
    task.updatedAt = nowIso()
    this.store.saveTask(task)
    this._emitEvent(task, 'status', { status, ...extra })
  }

  _step(task, step, status, extra = {}) {
    this._emitEvent(task, 'step', { step, status, ...extra })
  }

  _sendResult(task, cardExtra = {}) {
    if (task.resultSent && !cardExtra.resend) return task.resultCard
    task.resultSent = true
    const card = {
      taskId: task.taskId,
      epicId: task.epicId || null,
      kind: task.kind,
      status: cardExtra.status || task.status || 'done',
      summary: String(cardExtra.summary || '').slice(0, 4000),
      answer: cardExtra.answer || undefined,
      branch: cardExtra.branch || task.branch || null,
      commit: cardExtra.commit || task.commit || null,
      filesChanged: cardExtra.filesChanged || [],
      tests: cardExtra.tests || [],
      decisions: cardExtra.decisions || [],
      assumptions: cardExtra.assumptions || [],
      openItems: cardExtra.openItems || [],
      artifacts: cardExtra.artifacts || [],
      usage: cardExtra.usage || task.usage || null,
      durationMs: task.startedAt ? Date.now() - Date.parse(task.startedAt) : null,
      attempts: task.attempts || 1,
      error: cardExtra.error || undefined,
      errorKind: cardExtra.errorKind || undefined,
      startedAt: task.startedAt || null,
      finishedAt: nowIso(),
    }
    task.resultCard = card
    task.status = card.status
    task.updatedAt = nowIso()
    this.store.saveTask(task)
    this._send('code.task.result', { taskId: task.taskId, epicId: task.epicId || null, agentId: task.agentId || null, subtask: !!task.parentTaskId, resultCard: card })
    this.store.appendLedger({ taskId: task.taskId, epicId: task.epicId || null, agentId: task.agentId || null, status: card.status, summary: card.summary.slice(0, 300), commit: card.commit })
    return card
  }

  _resultForCancelled(task) {
    return {
      status: 'cancelled',
      summary: task.cancelReason ? `已取消/打断：${task.cancelReason}（分支与已提交改动保留）` : '已取消（分支与已提交改动保留）',
      branch: task.branch || null,
      commit: task.commit || null,
    }
  }

  /* ---------------- 队列与调度 ---------------- */

  _pump() {
    if (this._pumpScheduled) return
    this._pumpScheduled = true
    setImmediate(() => {
      this._pumpScheduled = false
      if (!this.started) return
      for (const task of this.store.listTasks()) {
        if (task.status !== 'queued') continue
        if (this.running.has(task.taskId)) continue
        if (!this._canStart(task)) continue
        this._startTask(task)
      }
    })
  }

  _canStart(task) {
    if (task.agentId) {
      for (const ctx of this.running.values()) {
        if (ctx.task.agentId === task.agentId) return false
      }
    }
    if (task.kind === 'computer' && this.runningComputer) return false
    // Epic 子任务依赖
    if (task.parentTaskId && task.epicId) {
      const epic = this.store.getEpic(task.epicId)
      const deps = task.dependsOnKeys || []
      for (const key of deps) {
        const dep = this._epicSubtaskByKey(epic, key)
        if (!dep) continue
        if (!['done', 'ready', 'merged'].includes(dep.status)) return false
      }
    }
    return true
  }

  _epicSubtaskByKey(epic, key) {
    if (!epic) return null
    for (const id of epic.subtaskIds || []) {
      const t = this.store.getTask(id)
      if (t && t.epicSubtaskKey === key) return t
    }
    return null
  }

  /** Epic 中止时取消其余未完成子任务（排队中的直接发取消结果，运行中的杀 codex 并 abort） */
  _cancelEpicSiblings(epic, reason, exceptIds = []) {
    const skip = new Set(exceptIds)
    for (const sid of epic?.subtaskIds || []) {
      if (skip.has(sid)) continue
      const s = this.store.getTask(sid)
      if (!s) continue
      if (!['queued', ...EPIC_ACTIVE].includes(s.status)) continue
      s.cancelled = true
      s.cancelReason = reason
      s.updatedAt = nowIso()
      this.store.saveTask(s)
      const ctx = this.running.get(s.taskId)
      if (ctx) {
        ctx.killedByInterrupt = true
        try { if (ctx.codexRunKey) this.runner.kill(ctx.codexRunKey) } catch {}
        try { ctx.abort.abort(new Error(reason)) } catch {}
        if (ctx.pendingQuestion) { try { ctx.pendingQuestion.resolve('__INTERRUPTED__') } catch {} }
      } else {
        this._finalizeCancelled(s)
      }
    }
  }

  _startTask(task) {
    const ctx = {
      task,
      abort: new AbortController(),
      killedByInterrupt: false,
      watchdogTimeout: false,
      codexRunKey: null,
      currentRun: null,
      startedAt: Date.now(),
      usage: { turns: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      pendingQuestion: null,
    }
    this.running.set(task.taskId, ctx)
    if (task.kind === 'computer') this.runningComputer = task.taskId
    if (task.agentId) {
      const agent = this.store.agents[task.agentId]
      if (agent) this.store.updateAgent(task.agentId, { status: 'busy', currentTaskId: task.taskId, lastActiveAt: nowIso() })
    }
    task.startedAt = task.startedAt || nowIso()
    task.attempts = (task.attempts || 0) + 1
    this.store.saveTask(task)
    this._runTask(task, ctx).catch((err) => this.log?.error?.('[code-daemon] runTask crashed', err?.message || err))
  }

  async _runTask(task, ctx) {
    try {
      if (task.kind === 'query') await this._runQuery(task, ctx)
      else if (task.kind === 'computer') await this._runComputer(task, ctx)
      else if (task.parentTaskId) await this._runEpicSubtask(task, ctx)
      else await this._runChange(task, ctx)
    } catch (err) {
      if (task.cancelled || ctx.killedByInterrupt) {
        this._finalizeCancelled(task)
      } else {
        this._finalizeFailed(task, err)
      }
    } finally {
      this.running.delete(task.taskId)
      if (this.runningComputer === task.taskId) this.runningComputer = null
      if (task.agentId) {
        const agent = this.store.agents[task.agentId]
        if (agent && agent.currentTaskId === task.taskId) {
          this.store.updateAgent(task.agentId, { status: agent.status === 'archived' ? 'archived' : 'idle', currentTaskId: null, lastActiveAt: nowIso() })
        }
      }
      this._releaseLocks(task.taskId)
      this._releaseSlotSafe()
      this._pump()
    }
  }

  _finalizeCancelled(task) {
    if (task.resultSent) return
    task.status = 'cancelled'
    task.updatedAt = nowIso()
    this._emitEvent(task, 'status', { status: 'cancelled', cause: 'interrupt' })
    this._sendResult(task, this._resultForCancelled(task))
  }

  _finalizeFailed(task, err) {
    if (task.resultSent) return
    const message = String(err?.message || err || '未知错误').slice(0, 2000)
    const errorKind = err?.errorKind || (err instanceof GitError ? 'git' : 'error')
    task.status = 'failed'
    task.updatedAt = nowIso()
    if (task.epicId && task.epicId === task.taskId) {
      const epic = this.store.getEpic(task.epicId)
      if (epic && !EPIC_OK.has(epic.status)) {
        epic.status = 'failed'
        epic.error = message
        epic.updatedAt = nowIso()
        this.store.saveEpic(epic)
      }
    }
    this._emitEvent(task, 'status', { status: 'failed', error: message, errorKind })
    this._sendResult(task, { status: 'failed', summary: `任务失败：${message.slice(0, 300)}`, error: message, errorKind })
  }

  async _acquireSlot(signal) {
    if (signal?.aborted) return false
    if (this.activeCodex < this.maxCodex) { this.activeCodex += 1; return true }
    return new Promise((resolve) => {
      const entry = {
        resolve,
        onAbort: () => {
          const i = this.slotWaiters.indexOf(entry)
          if (i >= 0) this.slotWaiters.splice(i, 1)
          resolve(false)
        },
      }
      signal?.addEventListener?.('abort', entry.onAbort, { once: true })
      entry.cleanup = () => signal?.removeEventListener?.('abort', entry.onAbort)
      this.slotWaiters.push(entry)
    })
  }

  _releaseSlotSafe() { /* 槽位在 _codexTurn 的 finally 释放，这里不重复释放 */ }

  _releaseSlot() {
    this.activeCodex = Math.max(0, this.activeCodex - 1)
    this._wakeSlotWaiters()
  }

  _wakeSlotWaiters() {
    while (this.activeCodex < this.maxCodex && this.slotWaiters.length) {
      const entry = this.slotWaiters.shift()
      entry.cleanup?.()
      this.activeCodex += 1
      entry.resolve(true)
    }
  }

  _sleepAbortable(ms, signal) {
    if (!(ms > 0)) return Promise.resolve()
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve()
      let timer = null
      const onAbort = () => { if (timer) clearTimeout(timer); resolve() }
      timer = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve() }, ms)
      signal?.addEventListener?.('abort', onAbort, { once: true })
    })
  }

  async _codexTurn(ctx, task, { profile, worktree, prompt, threadId = null, timeoutMs = null, runKey = null }) {
    if (task.cancelled || ctx.abort.signal.aborted) throw new CancelledError()
    const got = await this._acquireSlot(ctx.abort.signal)
    if (!got) throw new CancelledError()
    try {
      const maxAttempts = Math.max(1, Number(this.config.providerRetryAttempts) || 2)
      const effectiveTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.runner.timeoutFor(profile)
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (task.cancelled || ctx.abort.signal.aborted) throw new CancelledError()
        const key = runKey && attempt === 1 ? runKey : `${task.taskId}:${profile}:${attempt}:${Date.now()}`
        ctx.codexRunKey = key
        ctx.currentRun = { key, profile, startedAt: Date.now(), timeoutMs: effectiveTimeout }
        let res
        try {
          res = await this.runner.runTurn({ profile, worktree, prompt, threadId, signal: ctx.abort.signal, timeoutMs, runKey: key })
        } finally {
          ctx.currentRun = null
        }
        ctx.usage.turns += 1
        ctx.usage.inputTokens += Number(res.usage?.input_tokens) || 0
        ctx.usage.outputTokens += Number(res.usage?.output_tokens) || 0
        ctx.usage.cachedTokens += Number(res.usage?.cached_input_tokens) || 0
        task.usage = { ...ctx.usage }
        this.store.saveTask(task)
        if (task.cancelled) throw new CancelledError()
        if (res.aborted) {
          if (ctx.watchdogTimeout) {
            ctx.watchdogTimeout = false
            const err = new Error(`${profile} codex 被 watchdog 终止（超时或进程丢失）`)
            err.errorKind = 'timeout'
            throw err
          }
          throw new CancelledError()
        }
        if (res.errorKind) {
          const detail = (res.errorText || res.stderrTail || res.finalMessage || '').replace(/\s+/g, ' ').trim().slice(0, 600) || `exit=${res.exitCode}`
          const err = new Error(`${profile} codex 失败（${res.errorKind}）：${detail}`)
          err.errorKind = res.errorKind
          err.result = res
          if (res.errorKind === 'provider_error' && attempt < maxAttempts && !task.cancelled && !ctx.abort.signal.aborted) {
            this._step(task, profile, 'retry', { errorKind: res.errorKind, attempt, message: detail.slice(0, 240) })
            this.log?.warn?.(`[code-daemon] ${task.taskId} ${profile} 中转站/上游错误，${this.config.providerRetryDelayMs ?? 3000}ms 后重试（${attempt}/${maxAttempts}）：${detail.slice(0, 200)}`)
            await this._sleepAbortable(Number(this.config.providerRetryDelayMs ?? 3000) * attempt, ctx.abort.signal)
            continue
          }
          throw err
        }
        return res
      }
      throw new Error(`${profile} codex 重试次数耗尽`)
    } finally {
      ctx.codexRunKey = null
      ctx.currentRun = null
      this._releaseSlot()
    }
  }

  /* ---------------- 问题 / 等待用户 ---------------- */

  async _askQuestion(task, ctx, { kind, question, options = [], context = '' }) {
    const q = this.store.createQuestion({ taskId: task.taskId, epicId: task.epicId || null, kind, question, options, context })
    const prevStatus = task.status
    task.status = 'waiting_user'
    task.updatedAt = nowIso()
    this.store.saveTask(task)
    this._emitEvent(task, 'status', { status: 'waiting_user', questionId: q.questionId, kind })
    this._send('code.task.question', { questionId: q.questionId, taskId: task.taskId, epicId: task.epicId || null, kind, question: q.question, options: q.options, context: q.context, createdAt: q.createdAt })
    const answer = await new Promise((resolve) => {
      this.waitingQuestions.set(q.questionId, { resolve, taskId: task.taskId })
      ctx.pendingQuestion = { questionId: q.questionId, resolve }
    })
    ctx.pendingQuestion = null
    this.waitingQuestions.delete(q.questionId)
    if (task.cancelled || answer === '__INTERRUPTED__') throw new CancelledError()
    task.status = prevStatus === 'waiting_user' ? 'running' : prevStatus
    task.updatedAt = nowIso()
    this.store.saveTask(task)
    this._emitEvent(task, 'status', { status: task.status, questionId: q.questionId, answered: true })
    return String(answer ?? '')
  }

  _onAnswer(payload = {}) {
    const questionId = payload.questionId
    if (!questionId) return
    this.store.answerQuestion(questionId, payload.answer)
    const waiter = this.waitingQuestions.get(questionId)
    if (waiter) {
      this.waitingQuestions.delete(questionId)
      try { waiter.resolve(String(payload.answer ?? '')) } catch {}
    }
  }

  /* ---------------- 任务入口 ---------------- */

  _onTaskRequest(payload = {}) {
    const taskId = payload.taskId || newId('ct')
    if (this.store.getTask(taskId)) {
      // 幂等：重复 request 不重复建
      const existing = this.store.getTask(taskId)
      if (existing.resultSent && existing.resultCard) this._send('code.task.result', { taskId, epicId: existing.epicId || null, agentId: existing.agentId || null, subtask: !!existing.parentTaskId, resultCard: existing.resultCard })
      return
    }
    const task = {
      taskId,
      kind: ['change', 'query', 'computer'].includes(payload.kind) ? payload.kind : 'change',
      requirement: String(payload.requirement || '').slice(0, 8000),
      context: String(payload.context || '').slice(0, 8000),
      source: payload.source || 'manual',
      priority: Number(payload.priority) || 0,
      status: 'queued',
      agentId: null,
      epicId: null,
      parentTaskId: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      startedAt: null,
      seq: 0,
      attempts: 0,
      rework: 0,
      plan: null,
      resultCard: null,
      resultSent: false,
      commit: null,
      branch: null,
    }
    this.store.saveTask(task)
    this._emitEvent(task, 'created', { kind: task.kind, status: 'queued', source: task.source })
    this._pump()
  }

  /* ---------------- 单组修改任务 ---------------- */

  _codeMap() {
    try {
      const p = path.join(this.git.repoDir, 'docs', 'CODE-MAP.md')
      if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').slice(0, 14000)
    } catch {}
    return ''
  }

  _agentList() {
    return this.store.listAgents().map((a) => ({ agentId: a.agentId, topic: a.topic, modules: a.modules || [], status: a.status, notes: a.notes || '' }))
  }

  _ephemeralCtx(task) {
    return { task, abort: new AbortController(), killedByInterrupt: false, codexRunKey: null, usage: { turns: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, pendingQuestion: null }
  }

  async _runChange(task, ctx) {
    this._setStatus(task, 'triaging')
    await this._acquireSlotForNonCodex()
    let triage
    try {
      triage = await this.manager.triage({ requirement: task.requirement, context: task.context, agents: this._agentList() })
    } finally { this._releaseNonCodexSlot() }
    if (task.cancelled) throw new CancelledError()
    this._emitEvent(task, 'step', { step: 'triage', status: 'done', scope: triage.scope, agentId: triage.agentId || null, newTopic: triage.newTopic || null, reason: triage.reason || '' })
    if (triage.scope === 'epic') { await this._runEpic(task, ctx, triage); return }

    const agentId = slugifyTopic(triage.agentId || triage.newTopic || 'general')
    const agent = this.store.ensureAgent(agentId, { topic: triage.newTopic || triage.agentId || agentId, modules: [] })
    task.agentId = agentId
    this.store.updateAgent(agentId, { status: 'busy', currentTaskId: task.taskId, lastActiveAt: nowIso() })
    this.store.saveTask(task)
    this._emitEvent(task, 'step', { step: 'agent', status: 'assigned', agentId })

    const { plan, agentObj } = await this._planTask(task, ctx, agentId, { goal: task.requirement, context: task.context })
    const decisionFeedback = await this._resolveDecisions(task, ctx, plan, agentId)
    await this._waitForLocks(task, ctx, plan.writeSet || [])
    try {
      const out = await this._devTestLoop(task, ctx, agentId, {
        goal: task.requirement,
        acceptance: plan.acceptance,
        plan,
        agentObj,
        extraFeedback: decisionFeedback,
        isEpic: false,
        epic: null,
      })
      this._finalizeReady(task, out)
    } finally {
      this._releaseLocks(task.taskId)
    }
  }

  // 非 codex 的串行槽（manager/computer-use 不占 codex 3 槽；这里只用于避免 manager 并发过载，暂用简单计数）
  async _acquireSlotForNonCodex() { this._nonCodex = (this._nonCodex || 0) + 1 }
  _releaseNonCodexSlot() { this._nonCodex = Math.max(0, (this._nonCodex || 0) - 1) }

  async _planTask(task, ctx, agentId, { goal, context = '', contract = '', feedback = '' }) {
    const agent = this.store.ensureAgent(agentId)
    const prompt = buildPlannerPrompt({
      taskId: task.taskId, agentId, topic: agent.topic, requirement: goal, context: context || task.context,
      agentNotes: agent.notes || '', codeMap: this._codeMap(), decisions: this.store.listDecisions(),
      contract, hotFiles: HOT_FILES, feedback,
    })
    let lastFeedback = feedback
    for (let attempt = 1; attempt <= 2; attempt++) {
      this._setStatus(task, 'planning')
      this._step(task, 'plan', 'running', { attempt })
      const res = await this._codexTurn(ctx, task, { profile: 'planner', worktree: this.git.repoDir, prompt: attempt === 1 ? prompt : `${prompt}\n\n上轮输出不是合法计划，请修正：${lastFeedback}`, threadId: agent.plannerThreadId })
      if (res.threadId && agent.plannerThreadId !== res.threadId) this.store.updateAgent(agentId, { plannerThreadId: res.threadId })
      if (task.cancelled) throw new CancelledError()
      const plan = extractJson(res.finalMessage)
      const v = validatePlan(plan)
      if (v.ok) {
        task.plan = plan
        this.store.saveTask(task)
        this._step(task, 'plan', 'done', { summary: plan.summary, steps: plan.steps.length, writeSet: plan.writeSet })
        return { plan, agentObj: agent }
      }
      lastFeedback = v.errors.join('；')
      this._step(task, 'plan', 'retry', { errors: v.errors, attempt })
    }
    throw new Error(`planner 连续两次输出不合法计划：${lastFeedback}`)
  }

  async _resolveDecisions(task, ctx, plan, agentId) {
    const feedback = []
    const decisions = Array.isArray(plan?.decisions) ? plan.decisions : []
    for (const d of decisions) {
      if (!d || !d.key) continue
      const existing = this.store.getDecision(d.key)
      if (existing) {
        if (JSON.stringify(existing.value) !== JSON.stringify(d.value)) {
          const q = await this._managerDecisionQuestion(task, ctx, { key: d.key, existing, proposed: d, agentId })
          const answer = await this._askQuestion(task, ctx, { kind: 'requirement_conflict', question: q.question, options: q.options, context: `决策 ${d.key}：已有 ${JSON.stringify(existing.value)}，本任务建议 ${JSON.stringify(d.value)}（${d.rationale || '-'}）` })
          const chosen = this._pickDecisionAnswer(answer, q.options, existing, d)
          this.store.recordDecision({ key: d.key, value: chosen, source: 'user', decidedBy: 'user', taskId: task.taskId, rationale: `冲突裁决：${answer.slice(0, 200)}` })
          if (JSON.stringify(chosen) === JSON.stringify(d.value)) feedback.push(`用户裁决：${d.key} 取新值 ${JSON.stringify(chosen)}（原值 ${JSON.stringify(existing.value)} 已被替换）`)
          else feedback.push(`用户裁决：${d.key} 保持 ${JSON.stringify(chosen)}，不要改成 ${JSON.stringify(d.value)}`)
          this._emitEvent(task, 'decision', { key: d.key, value: chosen, source: 'user' })
        }
      } else {
        this.store.recordDecision({ key: d.key, value: d.value, source: d.source || 'planner', decidedBy: 'planner', taskId: task.taskId, rationale: d.rationale || '' })
      }
    }
    return feedback.join('\n')
  }

  _pickDecisionAnswer(answer, options, existing, proposed) {
    const text = String(answer || '').trim()
    if (options?.[0] && text === options[0]) return existing.value
    if (options?.[1] && text === options[1]) return proposed.value
    if (String(text) === String(proposed.value) || text.includes(`改为`) || text.includes(String(proposed.value))) {
      if (!text.includes('保持') && !text.includes('不改')) {
        const parsed = extractJson(text)
        if (parsed && parsed.value !== undefined) return parsed.value
        if (typeof proposed.value === 'number') { const n = Number(text.replace(/[^0-9.-]/g, '')); if (Number.isFinite(n)) return n }
        if (typeof proposed.value === 'boolean') { if (/true|是|开启|取/.test(text)) return true; if (/false|否|关闭/.test(text)) return false }
        return proposed.value
      }
    }
    return existing.value
  }

  async _managerDecisionQuestion(task, ctx, args) {
    try {
      return await this.manager.decisionQuestion({ ...args, taskId: task.taskId, agentId: args.agentId })
    } catch {
      return { question: `参数 ${args.key} 已定为 ${JSON.stringify(args.existing.value)}，本任务建议 ${JSON.stringify(args.proposed.value)}，要以哪个为准？`, options: [`保持 ${JSON.stringify(args.existing.value)}`, `改为 ${JSON.stringify(args.proposed.value)}`] }
    }
  }

  /* ---------------- 锁 ---------------- */

  _pathsOverlap(a, b) {
    const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '')
    const x = norm(a), y = norm(b)
    if (!x || !y) return false
    return x === y || x.startsWith(y + '/') || y.startsWith(x + '/')
  }

  _otherLocks(taskId) {
    const out = []
    for (const [p, owner] of this.locks.entries()) if (owner !== taskId) out.push(p)
    return out
  }

  _acquireLocks(task, writeSet = []) {
    const paths = (writeSet || []).map((p) => String(p).replace(/\\/g, '/')).filter(Boolean)
    for (const p of paths) {
      for (const other of this._otherLocks(task.taskId)) {
        if (this._pathsOverlap(p, other)) throw new Error(`writeSet 与运行中任务冲突：${p} ↔ ${other}`)
      }
    }
    for (const p of paths) this.locks.set(p, task.taskId)
    task.writeSet = paths
    this.store.saveTask(task)
  }

  _releaseLocks(taskId) {
    for (const [p, owner] of [...this.locks.entries()]) if (owner === taskId) this.locks.delete(p)
  }

  async _waitForLocks(task, ctx, writeSet = []) {
    const deadline = Date.now() + 15 * 60000
    for (;;) {
      if (task.cancelled || ctx.abort.signal.aborted) throw new CancelledError()
      try { this._acquireLocks(task, writeSet); return } catch (err) {
        if (Date.now() > deadline) throw new Error(`等待写锁超时：${err.message}`)
        await new Promise((r) => setTimeout(r, 2000))
      }
    }
  }

  /* ---------------- 冲突整合（rebase/merge 进行中，由 codex 消冲突标记） ---------------- */

  async _runConflictFixTurn({ task, ctx, cwd, conflicts, otherDiff, attempt, threadId, goal, acceptance, upstream, action, agentId }) {
    const prompt = buildConflictPrompt({ taskId: task.taskId, agentId: agentId || 'dev', goal: goal || task.requirement, acceptance: acceptance || task.plan?.acceptance || [], conflicts, otherDiff, attempt, inProgress: true, upstream, action })
    const res = await this._codexTurn(ctx, task, { profile: 'dev', worktree: cwd, prompt, threadId: threadId || null, timeoutMs: this.runner.timeouts.conflictMs })
    return res
  }

  async _rebaseWithCodexFix({ task, ctx, cwd, upstream, agentId, goal, acceptance, otherDiff = '', threadId }) {
    const runCtx = ctx || this._ephemeralCtx(task)
    try { this.git.fetch() } catch (err) { this.log?.warn?.(`[code-daemon] fetch 失败（继续用本地 origin/main）：${String(err?.message || err).slice(0, 200)}`) }
    let stashed = false
    try {
      const stash = this.git.stashDirty(cwd, `polaris: auto-stash before rebase ${upstream} (${task.taskId})`)
      stashed = !!stash.stashed
      if (stashed) this.log?.warn?.(`[code-daemon] ${task.taskId} 工作区不干净，rebase 前已自动 stash（${String(stash.ref).slice(0, 8)}）`)
    } catch (err) {
      throw new GitError(`自动暂存工作区失败：${err?.message || err}`)
    }
    const first = this.git.git(['rebase', upstream], { cwd, allowFail: true })
    if (first.ok) return { head: this.git.headSha(cwd), fixed: false, stashed }
    let conflicts = this.git._conflictFiles(cwd)
    if (!conflicts.length) {
      this.git.git(['rebase', '--abort'], { cwd, allowFail: true })
      throw new GitError(`rebase ${upstream} 失败：${(first.stderr || first.stdout).slice(0, 500)}`)
    }
    const agent = agentId ? this.store.agents[agentId] : null
    let th = threadId !== undefined ? threadId : (agent?.devThreadId || null)
    for (let attempt = 1; attempt <= 2; attempt++) {
      const res = await this._runConflictFixTurn({ task, ctx: runCtx, cwd, conflicts, otherDiff, attempt, threadId: th, goal, acceptance, upstream, action: 'rebase', agentId })
      if (res.threadId && agent && agentId && !String(agentId).startsWith('_')) { th = res.threadId; this.store.updateAgent(agentId, { devThreadId: th }) }
      try { this.git.git(['add', '-A'], { cwd }) } catch {}
      const cont = this.git.git(['-c', 'core.editor=true', 'rebase', '--continue'], { cwd, allowFail: true })
      if (cont.ok) return { head: this.git.headSha(cwd), fixed: true, stashed }
      conflicts = this.git._conflictFiles(cwd)
      if (!conflicts.length) {
        this.git.git(['rebase', '--abort'], { cwd, allowFail: true })
        throw new GitError(`rebase --continue 失败：${(cont.stderr || cont.stdout).slice(0, 500)}`)
      }
    }
    this.git.git(['rebase', '--abort'], { cwd, allowFail: true })
    throw new ConflictError(`冲突整合失败（${conflicts.join(', ')}）`, conflicts)
  }

  async _mergeWithCodexFix({ task, ctx, cwd, sourceBranch, agentId, goal, acceptance, otherDiff = '' }) {
    const runCtx = ctx || this._ephemeralCtx(task)
    const first = this.git.git(['merge', '--no-ff', '--no-edit', sourceBranch], { cwd, allowFail: true })
    if (first.ok) return { head: this.git.headSha(cwd), fixed: false }
    let conflicts = this.git._conflictFiles(cwd)
    if (!conflicts.length) {
      this.git.git(['merge', '--abort'], { cwd, allowFail: true })
      throw new GitError(`合并 ${sourceBranch} 失败：${(first.stderr || first.stdout).slice(0, 500)}`)
    }
    for (let attempt = 1; attempt <= 2; attempt++) {
      await this._runConflictFixTurn({ task, ctx: runCtx, cwd, conflicts, otherDiff, attempt, threadId: null, goal, acceptance, upstream: sourceBranch, action: 'merge', agentId })
      try { this.git.git(['add', '-A'], { cwd }) } catch {}
      const cont = this.git.git(['-c', 'core.editor=true', 'commit', '--no-edit'], { cwd, allowFail: true })
      if (cont.ok) return { head: this.git.headSha(cwd), fixed: true }
      conflicts = this.git._conflictFiles(cwd)
      if (!conflicts.length) {
        this.git.git(['merge', '--abort'], { cwd, allowFail: true })
        throw new GitError(`合并冲突收尾失败：${(cont.stderr || cont.stdout).slice(0, 500)}`)
      }
    }
    this.git.git(['merge', '--abort'], { cwd, allowFail: true })
    throw new ConflictError(`合并冲突整合失败（${conflicts.join(', ')}）`, conflicts)
  }

  async _recentMainDiff(limit = 8000) {
    try {
      const out = this.git.git(['log', '--oneline', '-8', 'origin/main'], { cwd: this.git.repoDir, allowFail: true }).stdout
      return out.slice(0, limit)
    } catch { return '' }
  }

  /* ---------------- dev / tester / checks 循环 ---------------- */

  async _devTestLoop(task, ctx, agentId, { goal, acceptance, plan, agentObj, extraFeedback = '', isEpic = false, epic = null }) {
    const wd = this.git.ensureGroupWorktree(agentId).dir
    const branch = this.git.groupPaths(agentId).branch
    task.branch = branch
    let feedback = extraFeedback || ''
    let rework = 0
    let devSummaryRaw = ''
    let devSummary = {}
    let verdict = null
    let checkResult = null
    let commit = null
    let turned = 0
    let devBase = null
    while (true) {
      if (task.cancelled) throw new CancelledError()
      // 同步基点：普通任务 rebase origin/main；Epic 子任务 rebase epic 分支（已在 epic 分支上）
      const upstream = isEpic && epic ? epic.branch : 'origin/main'
      try {
        await this._rebaseWithCodexFix({ task, ctx, cwd: wd, upstream, agentId, goal, acceptance, otherDiff: await this._recentMainDiff() })
      } catch (err) {
        if (err instanceof ConflictError) feedback += `\n分支 rebase ${upstream} 仍冲突（${err.conflicts.join(', ')}），请先手工解决。`
        else throw err
      }
      this._setStatus(task, 'running', { phase: 'dev', rework })
      this._step(task, 'dev', 'running', { rework })
      const devPrompt = buildDevPrompt({
        taskId: task.taskId, agentId, goal, acceptance, plan, contract: task.contractText || '', decisions: this.store.listDecisions(),
        feedback, rework, isEpic, epicId: epic?.epicId || '', repoDir: this.git.repoDir,
      })
      const beforeHead = this.git.headSha(wd)
      devBase = beforeHead
      const res = await this._codexTurn(ctx, task, { profile: 'dev', worktree: wd, prompt: devPrompt, threadId: agentObj?.devThreadId || null })
      turned += 1
      if (res.threadId && agentObj && agentObj.devThreadId !== res.threadId) this.store.updateAgent(agentId, { devThreadId: res.threadId })
      if (task.cancelled) throw new CancelledError()
      devSummaryRaw = res.finalMessage || ''
      devSummary = extractJson(devSummaryRaw) || {}
      let newCommit = null
      try {
        newCommit = this.git.commitAll(wd, `task(${task.taskId})${isEpic ? ` [epic ${epic.epicId}]` : ''}: ${String(devSummary.summary || task.requirement).slice(0, 120)} [rework ${rework}]`)
      } catch (err) {
        throw new Error(`自动提交失败：${err?.message || err}`)
      }
      let selfCommitted = false
      if (!newCommit) {
        // dev 自己执行了 git commit：commitAll 看到干净工作区返回 null，但 HEAD 已前进，同样算本轮产出
        const afterHead = this.git.headSha(wd)
        if (afterHead !== beforeHead) { newCommit = afterHead; selfCommitted = true }
      }
      if (!newCommit) {
        rework += 1
        if (rework > 2) {
          const detail = [
            commit ? `已有提交 ${String(commit).slice(0, 10)}` : '',
            feedback ? `最近反馈：${String(feedback).replace(/\s+/g, ' ').slice(0, 300)}` : '',
          ].filter(Boolean).join('；')
          throw new Error(`dev 多轮没有产生任何改动${detail ? `（${detail}）` : ''}`)
        }
        feedback = [feedback, '上一轮没有产生任何文件改动；请实际修改代码完成需求。'].filter(Boolean).join('\n').slice(-2000)
        continue
      }
      commit = newCommit
      task.commit = commit
      task.rework = rework
      this.store.saveTask(task)
      this._step(task, 'dev', 'done', { commit, rework, ...(selfCommitted ? { selfCommitted: true } : {}) })

      // tester 独立验收
      this._setStatus(task, 'verifying', { phase: 'test' })
      this._step(task, 'test', 'running', { rework })
      const testDir = this.git.ensureTesterWorktree(agentId).dir
      this.git.checkoutTester(testDir, commit)
      let diff = ''
      const baseRef = devBase || `${commit}~1`
      try { diff = this.git.diffText(testDir, baseRef, commit, 30000) } catch { diff = this.git.showCommit(testDir, commit, 30000) }
      const testerPrompt = buildTesterPrompt({ taskId: task.taskId, agentId, goal, acceptance, plan, diff, devSummary: devSummaryRaw, commit, isEpic })
      const tRes = await this._codexTurn(ctx, task, { profile: 'tester', worktree: testDir, prompt: testerPrompt, threadId: agentObj?.testerThreadId || null })
      if (tRes.threadId && agentObj && agentObj.testerThreadId !== tRes.threadId) this.store.updateAgent(agentId, { testerThreadId: tRes.threadId })
      if (task.cancelled) throw new CancelledError()
      verdict = extractJson(tRes.finalMessage)
      if (!verdict || !['pass', 'reject'].includes(verdict.verdict)) {
        verdict = { verdict: 'reject', summary: '测试者未输出合法 JSON verdict', feedback: `测试者最终输出不是合法 verdict JSON：${String(tRes.finalMessage || '').slice(0, 500)}`, checks: [], testsRun: [] }
      }
      this._step(task, 'test', verdict.verdict === 'pass' ? 'done' : 'reject', { verdict: verdict.verdict, summary: verdict.summary || '' })
      if (verdict.verdict !== 'pass') {
        rework += 1
        task.rework = rework
        this.store.saveTask(task)
        if (rework > 2) throw new Error(`测试未通过且返工已达上限：${String(verdict.feedback || verdict.summary || '').slice(0, 500)}`)
        feedback = `测试未通过（第 ${rework} 次返工），按以下反馈修复：\n${JSON.stringify(verdict.checks || [], null, 2).slice(0, 2000)}\n反馈：${verdict.feedback || verdict.summary || ''}`
        continue
      }

      // 程序化门禁
      checkResult = this._runChecks(wd, commit, devBase || `${commit}~1`)
      if (!checkResult.ok) {
        rework += 1
        task.rework = rework
        this.store.saveTask(task)
        this._step(task, 'checks', 'fail', { checks: checkResult.checks })
        if (rework > 2) throw new Error(`门禁检查未通过且返工已达上限：${checkResult.checks.filter((c) => c.status === 'fail').map((c) => c.output).join('；').slice(0, 500)}`)
        feedback = `门禁检查未通过，请修复：\n${JSON.stringify(checkResult.checks.filter((c) => c.status === 'fail'), null, 2).slice(0, 2000)}`
        continue
      }
      this._step(task, 'checks', 'done', { checks: checkResult.checks })
      break
    }
    const planDecisions = (plan?.decisions || []).map((d) => ({ key: d.key, value: d.value, source: d.source || 'planner' }))
    return {
      agentId, agentObj, plan, goal, acceptance, commit, branch, wd,
      devSummary, devSummaryRaw, verdict, checkResult,
      filesChanged: this.git.changedFiles(wd, devBase || `${commit}~1`, commit),
      tests: [...(verdict.testsRun || []), ...checkResult.checks],
      decisions: [...planDecisions, ...(Array.isArray(devSummary.decisions) ? devSummary.decisions : [])],
      assumptions: Array.isArray(devSummary.assumptions) ? devSummary.assumptions : [],
      openItems: Array.isArray(devSummary.openItems) ? devSummary.openItems : [],
    }
  }

  _runChecks(wd, commit, base = `${commit}~1`) {
    const checks = []
    const files = this.git.changedFiles(wd, base, commit)
    for (const f of files) {
      if (FORBIDDEN_PATH.test(f)) { checks.push({ name: `forbidden:${f}`, cmd: '', status: 'fail', output: '包含禁止提交的敏感文件' }); continue }
      if (this.config.checks?.nodeCheck !== false && /\.(mjs|cjs|js)$/i.test(f) && !/node_modules\//.test(f)) {
        const r = spawnSync(process.execPath, ['--check', path.join(wd, f)], { encoding: 'utf8', timeout: 30000, windowsHide: true })
        checks.push({ name: `node --check ${f}`, cmd: `node --check ${f}`, status: r.status === 0 ? 'pass' : 'fail', output: String(r.stderr || r.stdout || '').slice(0, 800) })
      }
    }
    for (const cmd of this.config.checks?.extraCommands || []) {
      const r = spawnSync(cmd, { cwd: wd, encoding: 'utf8', timeout: 300000, shell: true, windowsHide: true })
      checks.push({ name: cmd, cmd, status: r.status === 0 ? 'pass' : 'fail', output: String(r.stderr || r.stdout || '').slice(-800) })
    }
    return { ok: checks.every((c) => c.status === 'pass'), checks }
  }

  _finalizeReady(task, out) {
    // 若任务在收尾期间被取消：按取消处理
    if (task.cancelled) { this._finalizeCancelled(task); return }
    task.plan = out.plan
    task.commit = out.commit
    task.branch = out.branch
    task.updatedAt = nowIso()
    const summary = String(out.devSummary?.summary || out.plan?.summary || '改动已完成').slice(0, 1200)
    this._emitEvent(task, 'status', { status: 'ready', commit: out.commit, branch: out.branch })
    this._sendResult(task, {
      status: 'ready',
      summary,
      branch: out.branch,
      commit: out.commit,
      filesChanged: out.filesChanged,
      tests: out.tests,
      decisions: out.decisions,
      assumptions: out.assumptions,
      openItems: out.openItems,
    })
    if (task.agentId) this.store.updateAgent(task.agentId, { notes: this._mergeNotes(task.agentId, summary), lastActiveAt: nowIso() })
  }

  _mergeNotes(agentId, text) {
    const agent = this.store.agents[agentId]
    const prev = String(agent?.notes || '')
    const line = `- [${nowIso().slice(0, 10)}] ${String(text || '').slice(0, 200)}`
    return (prev ? prev + '\n' : '') + line.slice(0, 1500)
  }

  /* ---------------- 查询任务（只读） ---------------- */

  async _runQuery(task, ctx) {
    const text = task.requirement
    const lower = text.toLowerCase()
    const agents = this.store.listAgents()
    const matched = agents.find((a) => [a.agentId, a.topic, ...(a.modules || [])].filter(Boolean).some((n) => lower.includes(String(n).toLowerCase().replace(/^packages\//, ''))))
    const agentId = matched?.agentId || null
    const agent = matched || null
    this._emitEvent(task, 'step', { step: 'query', status: 'running', agentId })
    const prompt = buildQueryPrompt({ question: text, context: task.context, agents: this._agentList(), codeMap: this._codeMap(), agentNotes: agent?.notes || '' })
    const res = await this._codexTurn(ctx, task, { profile: 'planner', worktree: this.git.repoDir, prompt, threadId: agent?.plannerThreadId || null })
    if (res.threadId && agent && agent.plannerThreadId !== res.threadId) this.store.updateAgent(agent.agentId, { plannerThreadId: res.threadId })
    if (task.cancelled) throw new CancelledError()
    const parsed = extractJson(res.finalMessage)
    let answer = ''
    if (parsed && typeof parsed.answer === 'string') {
      answer = parsed.answer.trim()
      if (Array.isArray(parsed.references) && parsed.references.length) answer += `\n\n参考：\n${parsed.references.slice(0, 12).map((r) => `- ${r}`).join('\n')}`
    } else {
      answer = String(res.finalMessage || '').trim()
    }
    if (!answer) throw new Error('查询没有返回答案')
    task.agentId = agentId
    this._emitEvent(task, 'status', { status: 'answered' })
    this._sendResult(task, { status: 'answered', kind: 'query', summary: answer.slice(0, 160), answer: answer.slice(0, 6000) })
  }

  /* ---------------- 电脑操作任务 ---------------- */

  async _runComputer(task, ctx) {
    this._setStatus(task, 'running', { phase: 'computer' })
    this._step(task, 'computer', 'running')
    let out
    try {
      out = await this.computerUse.runTask({ taskId: task.taskId, requirement: task.requirement, context: task.context })
    } catch (err) {
      throw new Error(`computer-use 执行失败：${err?.message || err}`)
    }
    if (task.cancelled) throw new CancelledError()
    const json = out.json || {}
    const summary = String(json.summary || out.text || '桌面操作完成').slice(0, 1500)
    task.updatedAt = nowIso()
    this._emitEvent(task, 'status', { status: 'done' })
    this._sendResult(task, {
      status: 'done',
      summary,
      answer: summary,
      openItems: Array.isArray(json.openItems) ? json.openItems : [],
    })
  }

  /* ---------------- Epic（跨功能） ---------------- */

  async _runEpic(task, ctx, triage) {
    const epicId = task.taskId
    task.epicId = epicId
    this.store.saveTask(task)
    const epic = {
      epicId, taskId: task.taskId, title: task.requirement.slice(0, 80), goal: task.requirement, acceptance: [],
      status: 'planning', branch: `epic/${epicId}`, baseCommit: null, epicCommit: null, mergeCommit: null,
      plan: null, summary: '', contract: null, contractFiles: [], subtaskIds: [], createdAt: nowIso(), updatedAt: nowIso(),
    }
    this.store.saveEpic(epic)
    this._setStatus(task, 'planning', { epicId })
    this._step(task, 'epic-plan', 'running')

    // 1) epic planner（一次性只读）
    const prompt = buildEpicPlannerPrompt({ taskId: epicId, requirement: task.requirement, context: task.context, agents: this._agentList(), codeMap: this._codeMap(), decisions: this.store.listDecisions(), hotFiles: HOT_FILES })
    let plan = null; let lastErr = ''
    for (let attempt = 1; attempt <= 2; attempt++) {
      const res = await this._codexTurn(ctx, task, { profile: 'epic-planner', worktree: this.git.repoDir, prompt: attempt === 1 ? prompt : `${prompt}\n\n上轮输出不合法：${lastErr}` })
      if (task.cancelled) throw new CancelledError()
      plan = extractJson(res.finalMessage)
      const v = validateEpicPlan(plan)
      if (v.ok) break
      lastErr = v.errors.join('；')
      plan = null
      this._step(task, 'epic-plan', 'retry', { errors: v.errors, attempt })
    }
    if (!plan) throw new Error(`epic planner 连续两次输出不合法计划：${lastErr}`)
    epic.plan = plan
    epic.summary = String(plan.epicSummary || plan.summary || '').slice(0, 2000)
    epic.acceptance = Array.isArray(plan.acceptance) ? plan.acceptance : []
    epic.updatedAt = nowIso()
    this.store.saveEpic(epic)
    this._step(task, 'epic-plan', 'done', { summary: epic.summary, tasks: plan.tasks.length })

    // 2) 功能组（确保空闲、干净、同步到 origin/main）
    this.git.fetch()
    const epicBase = this.git.revParse('origin/main')
    epic.baseCommit = epicBase
    const groupIds = new Set()
    for (const g of plan.groups) {
      const aid = slugifyTopic(g.topic)
      groupIds.add(aid)
      this.store.ensureAgent(aid, { topic: g.topic, modules: Array.isArray(g.modules) ? g.modules : [] })
    }
    for (const t of plan.tasks) groupIds.add(slugifyTopic(t.agentTopic))
    for (const aid of groupIds) {
      for (const rctx of this.running.values()) {
        if (rctx.task.agentId === aid && rctx.task.taskId !== task.taskId) throw new Error(`功能组 ${aid} 正忙（任务 ${rctx.task.taskId}），无法开始 Epic`)
      }
      const agent = this.store.ensureAgent(aid)
      // 把功能组分支 fast-forward / 重置到 epic 分支（由契约提交后执行）
    }

    // 3) 集成 worktree + 契约提交
    const epicWt = this.git.ensureEpicWorktree(epicId, { base: epicBase })
    epic.branch = epicWt.branch
    const contractFiles = Array.isArray(plan.contract?.files) ? plan.contract.files : []
    let contractCommit = null
    if (contractFiles.length) {
      try { contractCommit = this.git.writeFilesAndCommit(epicWt.dir, contractFiles, `epic(${epicId}): 接口契约`) } catch (err) { throw new Error(`契约提交失败：${err?.message || err}`) }
    }
    epic.epicCommit = contractCommit || this.git.headSha(epicWt.dir)
    epic.contract = { summary: String(plan.contract?.summary || '').slice(0, 3000), files: contractFiles.map((f) => ({ path: f.path })), commit: contractCommit }
    epic.status = 'contract'
    epic.updatedAt = nowIso()
    this.store.saveEpic(epic)
    this._step(task, 'contract', 'done', { files: contractFiles.map((f) => f.path), commit: contractCommit })

    // 4) 各功能组切到 epic 分支
    for (const aid of groupIds) {
      try {
        this.git.checkoutEpicBase(aid, epic.branch)
      } catch (err) {
        throw new Error(`功能组 ${aid} 准备 Epic 失败：${err?.message || err}`)
      }
    }

    // 5) 创建子任务
    const contractSummary = [epic.contract.summary, ...(contractFiles.length ? [`契约文件：${contractFiles.map((f) => f.path).join(', ')}`] : [])].filter(Boolean).join('\n')
    const created = []
    for (const t of plan.tasks) {
      if (t.contract === true) continue
      const aid = slugifyTopic(t.agentTopic)
      const sub = {
        taskId: newId('ct'),
        kind: 'change',
        requirement: String(t.goal || epic.goal),
        context: `Epic ${epicId} 子任务 ${t.key}；原始需求：${epic.goal}`,
        source: task.source,
        priority: task.priority,
        status: 'queued',
        agentId: aid,
        epicId,
        parentTaskId: epicId,
        epicSubtaskKey: t.key,
        epicGoal: String(t.goal || epic.goal),
        epicAcceptance: Array.isArray(t.acceptance) ? t.acceptance : [],
        dependsOnKeys: Array.isArray(t.dependsOn) ? t.dependsOn : [],
        contractText: contractSummary,
        writeSet: Array.isArray(t.writeSet) ? t.writeSet : [],
        createdAt: nowIso(), updatedAt: nowIso(), startedAt: null, seq: 0, attempts: 0, rework: 0, plan: null,
        resultCard: null, resultSent: false, commit: null, branch: null,
      }
      this.store.saveTask(sub)
      epic.subtaskIds.push(sub.taskId)
      created.push(sub)
    }
    epic.status = 'running'
    epic.updatedAt = nowIso()
    this.store.saveEpic(epic)
    this.store.saveTask(task)
    this._step(task, 'epic-tasks', 'created', { subtasks: created.map((s) => ({ taskId: s.taskId, agentId: s.agentId, key: s.epicSubtaskKey })) })
    this._pump()

    // 6) 等待所有子任务结束（任一失败/取消立即失败并取消其余子任务；依赖死锁/超时同样中止）
    const epicTimeoutMs = Number(this.config.epicTimeoutMs) > 0 ? Number(this.config.epicTimeoutMs) : 60 * 60000
    const epicDeadline = (Number(ctx.startedAt) || Date.now()) + epicTimeoutMs
    for (;;) {
      if (task.cancelled) throw new CancelledError()
      const subs = epic.subtaskIds.map((id) => this.store.getTask(id)).filter(Boolean)
      const bad = subs.filter((s) => !EPIC_OK.has(s.status) && !EPIC_ACTIVE.has(s.status) && s.status !== 'queued')
      if (bad.length) {
        this._cancelEpicSiblings(epic, `Epic ${epicId} 子任务失败，已取消剩余子任务`, bad.map((s) => s.taskId))
        throw new Error(`Epic 子任务未成功：${bad.map((s) => `${s.epicSubtaskKey || s.taskId}=${s.status}${(s.resultCard?.error || s.cancelReason) ? `（${String(s.resultCard?.error || s.cancelReason).slice(0, 200)}）` : ''}`).join(', ')}`)
      }
      const active = subs.filter((s) => EPIC_ACTIVE.has(s.status))
      const queued = subs.filter((s) => s.status === 'queued')
      if (!active.length && !queued.length) break
      if (queued.length && !active.length) {
        const startable = queued.some((s) => (s.dependsOnKeys || []).every((k) => {
          const dep = this._epicSubtaskByKey(epic, k)
          return !dep || EPIC_OK.has(dep.status)
        }))
        if (!startable) {
          this._cancelEpicSiblings(epic, `Epic ${epicId} 子任务依赖死锁，已取消剩余子任务`)
          throw new Error(`Epic 子任务依赖死锁：${queued.map((s) => `${s.epicSubtaskKey || s.taskId}(等待 ${(s.dependsOnKeys || []).join(',')})`).join(', ')}`)
        }
      }
      if (Date.now() > epicDeadline) {
        this._cancelEpicSiblings(epic, `Epic ${epicId} 超时，已取消剩余子任务`)
        throw new Error(`Epic 超时（超过 ${Math.round(epicTimeoutMs / 60000)} 分钟）：${subs.filter((s) => !EPIC_OK.has(s.status)).map((s) => `${s.epicSubtaskKey || s.taskId}=${s.status}`).join(', ')}`)
      }
      await new Promise((r) => setTimeout(r, 1500))
    }
    const subs = epic.subtaskIds.map((id) => this.store.getTask(id)).filter(Boolean)
    const bad = subs.filter((s) => !EPIC_OK.has(s.status))
    if (bad.length) throw new Error(`Epic 子任务未成功：${bad.map((s) => `${s.epicSubtaskKey || s.taskId}=${s.status}`).join(', ')}`)

    // 7) 集成评审（独立 tester 线程）
    this._setStatus(task, 'verifying', { phase: 'epic-review' })
    this._step(task, 'epic-review', 'running')
    const diff = this.git.diffText(epicWt.dir, epic.baseCommit, 'HEAD', 30000)
    const reviewPrompt = buildEpicReviewPrompt({ taskId: epicId, epicId, goal: task.requirement, acceptance: epic.acceptance.length ? epic.acceptance : [task.requirement], epicSummary: epic.summary, diff, contract: contractSummary })
    const reviewRes = await this._codexTurn(ctx, task, { profile: 'tester', worktree: epicWt.dir, prompt: reviewPrompt, threadId: null })
    if (task.cancelled) throw new CancelledError()
    const verdict = extractJson(reviewRes.finalMessage) || { verdict: 'reject', feedback: String(reviewRes.finalMessage || '').slice(0, 500) }
    this._step(task, 'epic-review', verdict.verdict === 'pass' ? 'done' : 'reject', { verdict: verdict.verdict, summary: verdict.summary || '' })
    if (verdict.verdict !== 'pass') throw new Error(`Epic 集成评审未通过：${String(verdict.feedback || verdict.summary || '').slice(0, 600)}`)

    // 8) Epic ready
    const epicCommit = this.git.headSha(epicWt.dir)
    epic.epicCommit = epicCommit
    epic.status = 'ready'
    epic.updatedAt = nowIso()
    this.store.saveEpic(epic)
    task.commit = epicCommit
    task.branch = epic.branch
    task.updatedAt = nowIso()
    this._emitEvent(task, 'status', { status: 'ready', commit: epicCommit, branch: epic.branch, epic: true })
    this._sendResult(task, {
      status: 'ready',
      summary: `${epic.summary || '跨功能需求已完成'}（${subs.length} 个子任务）`,
      branch: epic.branch,
      commit: epicCommit,
      filesChanged: this.git.changedFiles(epicWt.dir, epic.baseCommit, 'HEAD'),
      tests: subs.flatMap((s) => s.resultCard?.tests || []).slice(0, 20),
      openItems: Array.isArray(verdict.openItems) ? verdict.openItems : [],
    })
  }

  async _runEpicSubtask(task, ctx) {
    const epicId = task.epicId
    const epic = this.store.getEpic(epicId)
    if (!epic) throw new Error(`Epic 不存在：${epicId}`)
    const agentId = task.agentId
    const agent = this.store.ensureAgent(agentId, { topic: agentId })
    this.store.updateAgent(agentId, { status: 'busy', currentTaskId: task.taskId, lastActiveAt: nowIso() })
    this._emitEvent(task, 'step', { step: 'agent', status: 'assigned', agentId, epicId })
    const goal = task.epicGoal || task.requirement
    const acceptance = task.epicAcceptance?.length ? task.epicAcceptance : [goal]
    this._setStatus(task, 'planning')
    const prompt = buildPlannerPrompt({
      taskId: task.taskId, agentId, topic: agent.topic, requirement: goal,
      context: `Epic ${epicId}（${epic.summary || ''}）；原始需求：${epic.goal}`,
      agentNotes: agent.notes || '', codeMap: this._codeMap(), decisions: this.store.listDecisions(),
      contract: task.contractText || '', hotFiles: HOT_FILES, feedback: '',
    })
    let plan = null; let lastErr = ''
    for (let attempt = 1; attempt <= 2; attempt++) {
      const res = await this._codexTurn(ctx, task, { profile: 'planner', worktree: this.git.repoDir, prompt: attempt === 1 ? prompt : `${prompt}\n\n上轮输出不合法：${lastErr}`, threadId: agent.plannerThreadId })
      if (res.threadId && agent.plannerThreadId !== res.threadId) this.store.updateAgent(agentId, { plannerThreadId: res.threadId })
      if (task.cancelled) throw new CancelledError()
      plan = extractJson(res.finalMessage)
      const v = validatePlan(plan)
      if (v.ok) break
      lastErr = v.errors.join('；'); plan = null
    }
    if (!plan) throw new Error(`planner 连续两次输出不合法计划：${lastErr}`)
    // 合并 Epic 任务书验收与计划验收
    plan.acceptance = [...new Set([...(plan.acceptance || []), ...acceptance])]
    task.plan = plan
    this.store.saveTask(task)
    this._step(task, 'plan', 'done', { summary: plan.summary, steps: plan.steps.length, writeSet: plan.writeSet })
    const decisionFeedback = await this._resolveDecisions(task, ctx, plan, agentId)
    await this._waitForLocks(task, ctx, [...(task.writeSet || []), ...(plan.writeSet || [])])
    try {
      const out = await this._devTestLoop(task, ctx, agentId, { goal, acceptance: plan.acceptance, plan, agentObj: agent, extraFeedback: decisionFeedback, isEpic: true, epic })
      // 合入 epic 分支（冲突走 codex 冲突整合）
      const epicWt = this.git.ensureEpicWorktree(epicId)
      const branch = out.branch
      const otherDiff = this.git.showCommit(epicWt.dir, epic.epicCommit || epic.baseCommit, 8000)
      let mergeResult
      try {
        mergeResult = this.git.mergeInWorktree(epicWt.dir, branch, { message: `epic(${epicId}): merge ${branch}` })
      } catch (err) {
        if (!(err instanceof ConflictError)) throw err
        const fixed = await this._mergeWithCodexFix({ task, ctx, cwd: epicWt.dir, sourceBranch: branch, agentId, goal, acceptance: plan.acceptance, otherDiff })
        mergeResult = fixed.head
      }
      epic.epicCommit = mergeResult
      epic.updatedAt = nowIso()
      this.store.saveEpic(epic)
      task.status = 'done'
      task.commit = out.commit
      task.branch = branch
      task.updatedAt = nowIso()
      this.store.saveTask(task)
      this._emitEvent(task, 'status', { status: 'done', commit: out.commit, mergedInto: epic.branch, epicCommit: mergeResult, subtask: true })
      this._sendResult(task, {
        status: 'done',
        summary: `${out.devSummary?.summary || plan.summary || '子任务完成'}（已合入 Epic 分支）`,
        branch, commit: out.commit, filesChanged: out.filesChanged, tests: out.tests,
        decisions: out.decisions, assumptions: out.assumptions, openItems: out.openItems,
      })
      // 合入成功后把组分支同步到新的 epic head，便于下个子任务
      try { this.git.fetch() } catch (err) { this.log?.warn?.(`[code-daemon] fetch 失败（忽略）：${String(err?.message || err).slice(0, 200)}`) }
    } finally {
      this._releaseLocks(task.taskId)
    }
  }

  /* ---------------- 指令：打断 / 取消 / 合并 / 推送 ---------------- */

  async _onCommand(payload = {}) {
    const commandId = typeof payload.commandId === 'string' && payload.commandId.trim() ? payload.commandId : null
    if (!commandId) {
      this._send('code.command.result', { commandId: null, ok: false, error: 'commandId is required', data: { commit: null, actions: [] } })
      return { ok: false, error: 'commandId is required', results: [] }
    }
    const cached = this.store.getCommandResult(commandId)
    if (cached) {
      this._send('code.command.result', cached)
      return { ok: cached.ok, results: cached.data?.actions || [] }
    }
    const running = this.commandInFlight.get(commandId)
    if (running) {
      const result = await running
      this._send('code.command.result', result)
      return { ok: result.ok, results: result.data?.actions || [] }
    }
    const work = this._executeCommand(commandId, payload)
    this.commandInFlight.set(commandId, work)
    try {
      const result = await work
      this._send('code.command.result', result)
      return { ok: result.ok, results: result.data.actions }
    } finally {
      this.commandInFlight.delete(commandId)
    }
  }

  async _executeCommand(commandId, payload = {}) {
    const actions = Array.isArray(payload.actions) ? payload.actions : []
    const results = []
    let overallOk = true
    let firstError = null
    for (const action of actions) {
      let r
      try {
        if (action === 'interrupt' || action === 'cancel') r = this._handleInterrupt({ taskId: payload.taskId, agentId: payload.agentId, epicId: payload.epicId, action })
        else if (action === 'merge') r = await this._handleMerge({ taskId: payload.taskId, agentId: payload.agentId, epicId: payload.epicId })
        else if (action === 'push') r = this._handlePush({ taskId: payload.taskId, agentId: payload.agentId, epicId: payload.epicId })
        else if (action === 'deploy') r = { ok: false, error: 'deploy 由云端执行' }
        else r = { ok: false, error: `未知动作：${action}` }
      } catch (err) {
        r = { ok: false, error: String(err?.message || err).slice(0, 800) }
      }
      results.push({ action, ...r })
      if (!r.ok) { overallOk = false; if (!firstError) firstError = r.error }
    }
    const commit = results.find((r) => r.commit)?.commit || null
    const result = { commandId, ok: overallOk, error: firstError, data: { commit, actions: results } }
    this.store.saveCommandResult(commandId, result)
    return result
  }

  _findTaskForCommand({ taskId, agentId, epicId }) {
    if (taskId) return this.store.getTask(taskId)
    if (agentId) {
      const list = this.store.listTasks().filter((t) => t.agentId === agentId)
      return list.reverse().find((t) => ['ready', 'running', 'queued', 'planning', 'verifying', 'waiting_user', 'merged', 'pushed'].includes(t.status)) || list[list.length - 1] || null
    }
    return null
  }

  _handleInterrupt({ taskId, agentId, epicId, action = 'interrupt' }) {
    const repo = this.git.repoDir
    const targets = []
    if (taskId === 'all' || agentId === 'all') {
      for (const t of this.store.listTasks()) if (['queued', 'triaging', 'planning', 'running', 'verifying', 'waiting_user', 'ready'].includes(t.status)) targets.push(t)
    } else if (taskId) {
      const t = this.store.getTask(taskId)
      if (t) targets.push(t)
      // 打断 Epic 主任务时连带取消其子任务
      if (t && t.epicId === t.taskId) {
        const epic = this.store.getEpic(t.epicId)
        for (const sid of epic?.subtaskIds || []) {
          const s = this.store.getTask(sid)
          if (s && ['queued', 'triaging', 'planning', 'running', 'verifying', 'waiting_user'].includes(s.status)) targets.push(s)
        }
      }
    } else if (epicId) {
      const t = this.store.getTask(epicId)
      if (t) targets.push(t)
      const epic = this.store.getEpic(epicId)
      for (const sid of epic?.subtaskIds || []) {
        const s = this.store.getTask(sid)
        if (s && ['queued', 'triaging', 'planning', 'running', 'verifying', 'waiting_user'].includes(s.status)) targets.push(s)
      }
    } else if (agentId) {
      for (const t of this.store.listTasks()) {
        if (t.agentId === agentId && ['queued', 'triaging', 'planning', 'running', 'verifying', 'waiting_user', 'ready'].includes(t.status)) targets.push(t)
      }
    } else {
      return { ok: false, error: '需要 taskId / agentId / epicId（或 all）指定打断目标' }
    }
    const uniq = [...new Map(targets.map((t) => [t.taskId, t])).values()]
    if (!uniq.length) return { ok: false, error: 'not_running' }
    const affected = []
    for (const t of uniq) {
      const ctx = this.running.get(t.taskId)
      t.cancelled = true
      t.cancelReason = action === 'cancel' ? '用户取消' : '用户打断'
      if (ctx) {
        ctx.killedByInterrupt = true
        try { if (ctx.codexRunKey) this.runner.kill(ctx.codexRunKey) } catch {}
        try { ctx.abort.abort(new Error('interrupt')) } catch {}
        // 等待中的问题立即结束
        if (ctx.pendingQuestion) { try { ctx.pendingQuestion.resolve('__INTERRUPTED__') } catch {} }
        // _runTask 会走 finally 收尾；这里不重复发结果
        affected.push(t.taskId)
      } else {
        // 排队 / ready / waiting_user（无运行中 ctx）
        this._finalizeCancelled(t)
        if (t.agentId) {
          const agent = this.store.agents[t.agentId]
          if (agent && agent.currentTaskId === t.taskId) this.store.updateAgent(t.agentId, { status: 'idle', currentTaskId: null })
        }
        affected.push(t.taskId)
      }
    }
    // Epic 被中断：标 paused
    for (const t of uniq) {
      if (t.epicId === t.taskId) { const epic = this.store.getEpic(t.epicId); if (epic) { epic.status = 'paused'; epic.updatedAt = nowIso(); this.store.saveEpic(epic) } }
    }
    return { ok: true, taskIds: affected }
  }

  async _handleMerge({ taskId, agentId, epicId }) {
    let task = null
    let targetEpicId = epicId || null
    if (taskId) {
      task = this.store.getTask(taskId)
      if (task && task.epicId === task.taskId) targetEpicId = task.epicId
    } else if (agentId) {
      task = this._findTaskForCommand({ agentId })
      if (task && task.epicId === task.taskId) targetEpicId = task.epicId
    }
    if (targetEpicId) return this._mergeEpic(targetEpicId, task)
    if (!task) throw new Error('找不到要合并的任务')
    if (['merged', 'pushed'].includes(task.status)) return { ok: true, commit: task.commit, already: true }
    if (task.status !== 'ready') throw new Error(`任务 ${task.taskId} 当前状态 ${task.status}，尚未 ready`)
    const aid = task.agentId
    const { dir, branch } = this.git.groupPaths(aid)
    if (!this.git.worktreeExists(dir)) throw new Error(`功能组 worktree 不存在：${dir}`)
    if (this.git.isDirty(dir)) throw new Error(`功能组 ${aid} 工作区不干净，无法合并`)
    await this._rebaseWithCodexFix({ task, ctx: null, cwd: dir, upstream: 'origin/main', agentId: aid, goal: task.requirement, acceptance: task.plan?.acceptance || [], otherDiff: await this._recentMainDiff(), threadId: this.store.agents[aid]?.devThreadId || null })
    this.git.fetch()
    let mainCommit
    try {
      mainCommit = this.git.mergeToMain(branch, { message: `merge ${branch}: ${String(task.requirement).slice(0, 60)}` }).commit
    } catch (err) {
      if (!(err instanceof ConflictError)) throw err
      const fixed = await this._mergeWithCodexFix({ task, ctx: null, cwd: this.git.repoDir, sourceBranch: branch, agentId: aid, goal: task.requirement, acceptance: task.plan?.acceptance || [], otherDiff: await this._recentMainDiff() })
      mainCommit = fixed.head
    }
    task.status = 'merged'
    task.commit = mainCommit
    task.mergedAt = nowIso()
    task.updatedAt = nowIso()
    this.store.saveTask(task)
    this._emitEvent(task, 'status', { status: 'merged', commit: mainCommit })
    this.store.appendLedger({ taskId: task.taskId, agentId: aid, status: 'merged', commit: mainCommit })
    return { ok: true, commit: mainCommit }
  }

  async _mergeEpic(epicId, parentTask) {
    const epic = this.store.getEpic(epicId)
    if (!epic) throw new Error(`Epic 不存在：${epicId}`)
    if (['merged', 'pushed'].includes(epic.status)) return { ok: true, commit: epic.mergeCommit || parentTask?.commit, already: true }
    if (epic.status !== 'ready') throw new Error(`Epic ${epicId} 当前状态 ${epic.status}，尚未 ready`)
    const wt = this.git.epicPaths(epicId)
    if (!this.git.worktreeExists(wt.dir)) throw new Error(`Epic 集成 worktree 不存在：${wt.dir}`)
    const fakeTask = parentTask || { taskId: epicId, requirement: epic.goal, plan: { acceptance: epic.acceptance || [] } }
    const otherDiff = await this._recentMainDiff()
    await this._rebaseWithCodexFix({ task: fakeTask, ctx: null, cwd: wt.dir, upstream: 'origin/main', agentId: '_epic', goal: epic.goal, acceptance: epic.acceptance || [], otherDiff, threadId: null })
    this.git.fetch()
    let mainCommit
    try {
      mainCommit = this.git.mergeToMain(wt.branch, { message: `merge ${wt.branch}: ${epic.title}` }).commit
    } catch (err) {
      if (!(err instanceof ConflictError)) throw err
      const fixed = await this._mergeWithCodexFix({ task: fakeTask, ctx: null, cwd: this.git.repoDir, sourceBranch: wt.branch, agentId: '_epic', goal: epic.goal, acceptance: epic.acceptance || [], otherDiff })
      mainCommit = fixed.head
    }
    epic.status = 'merged'
    epic.mergeCommit = mainCommit
    epic.updatedAt = nowIso()
    this.store.saveEpic(epic)
    if (parentTask) {
      parentTask.status = 'merged'
      parentTask.commit = mainCommit
      parentTask.updatedAt = nowIso()
      this.store.saveTask(parentTask)
      this._emitEvent(parentTask, 'status', { status: 'merged', commit: mainCommit, epic: true })
    }
    this.store.appendLedger({ epicId, status: 'merged', commit: mainCommit })
    return { ok: true, commit: mainCommit }
  }

  _handlePush({ taskId, agentId, epicId }) {
    const commit = this.git.pushMain()
    // 标记相关任务/Epic 为 pushed
    const markPushed = (task) => {
      if (!task) return
      if (task.status === 'merged' || task.status === 'pushed') {
        task.status = 'pushed'
        task.pushedAt = nowIso()
        task.updatedAt = nowIso()
        this.store.saveTask(task)
        this._emitEvent(task, 'status', { status: 'pushed', commit })
      }
    }
    const task = taskId ? this.store.getTask(taskId) : (agentId ? this._findTaskForCommand({ agentId }) : null)
    if (task && task.epicId && task.epicId === task.taskId) {
      const epic = this.store.getEpic(task.epicId)
      if (epic) { epic.status = 'pushed'; epic.updatedAt = nowIso(); this.store.saveEpic(epic) }
      markPushed(task)
    } else if (task) markPushed(task)
    else {
      for (const t of this.store.listTasks()) if (t.status === 'merged') markPushed(t)
      for (const e of this.store.listEpics()) if (e.status === 'merged') { e.status = 'pushed'; e.updatedAt = nowIso(); this.store.saveEpic(e) }
    }
    return { ok: true, commit }
  }

  /* ---------------- 定时归档 ---------------- */

  /** 看门狗：回收异常卡死的运行上下文（codex 进程丢失 / 超过硬超时 / 活跃状态无 ctx） */
  _watchdog() {
    const now = Date.now()
    for (const [taskId, ctx] of [...this.running.entries()]) {
      const task = ctx.task
      if (!task || task.cancelled) continue
      const run = ctx.currentRun
      if (!run) continue
      const elapsed = now - run.startedAt
      const active = this.runner.active.has(run.key)
      const hardLimit = Number(run.timeoutMs) > 0 ? Number(run.timeoutMs) : this.runner.timeoutFor(run.profile)
      const lost = !active && elapsed > 60000
      if (!lost && elapsed <= hardLimit + 180000) continue
      this.log?.warn?.(`[code-daemon] watchdog: 任务 ${taskId} ${run.profile} ${lost ? 'codex 进程丢失' : '超过硬超时'}（已运行 ${Math.round(elapsed / 1000)}s），强制终止`)
      ctx.watchdogTimeout = true
      try { this.runner.kill(run.key) } catch {}
      try { ctx.abort.abort(new Error('watchdog timeout')) } catch {}
    }
    // 活跃状态但没有任何运行上下文（Epic 主任务由 _runEpic 自己看截止时间）
    for (const task of this.store.listTasks()) {
      if (!['triaging', 'planning', 'running', 'verifying'].includes(task.status)) continue
      if (task.epicId && task.epicId === task.taskId) continue
      if (this.running.has(task.taskId)) continue
      const updated = Date.parse(task.updatedAt || task.startedAt || 0) || 0
      if (!updated || now - updated < 10 * 60000) continue
      const message = '任务状态异常：没有运行上下文（watchdog 恢复）'
      this.log?.warn?.(`[code-daemon] watchdog: 任务 ${task.taskId} 状态 ${task.status} 但无运行上下文，标记失败`)
      task.status = 'failed'
      task.updatedAt = nowIso()
      this.store.saveTask(task)
      this._emitEvent(task, 'status', { status: 'failed', error: message, errorKind: 'watchdog' })
      this._sendResult(task, { status: 'failed', summary: `任务失败：${message}`, error: message, errorKind: 'watchdog' })
    }
  }

  _archiveIdleAgents() {
    const cutoff = Date.now() - (this.config.agentIdleMs || 3 * 3600 * 1000)
    let changed = false
    for (const a of Object.values(this.store.agents)) {
      if (a.status !== 'idle') continue
      if (this.running.size && [...this.running.values()].some((c) => c.task.agentId === a.agentId)) continue
      const last = Date.parse(a.lastActiveAt || 0) || 0
      if (last && last < cutoff) { a.status = 'archived'; a.archivedAt = nowIso(); changed = true }
    }
    if (changed) this.store.saveAgents()
  }

}

export { CancelledError }

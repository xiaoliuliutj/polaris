/**
 * Task 服务：显式后台任务 + 前台 Run 转后台（promote）
 *
 * 当前是单进程执行；租约只用于心跳与崩溃标记，跨设备续跑后续实现。
 * Task 与 Run 1:1；promote 不复制 Run，只挂观察者同步状态。
 */
import { ERROR_CODES, makeError } from '../../packages/shared/errors.mjs'

const LEASE_MS = 60000
const HEARTBEAT_MS = 15000

export class TaskService {
  constructor({ taskStore, runStore, conversation, deliveryStore, events, logger = console }) {
    this.taskStore = taskStore
    this.runStore = runStore
    this.conversation = conversation
    this.deliveryStore = deliveryStore
    this.events = events
    this.logger = logger
    this.leaseTimer = null
  }

  start() {
    if (this.leaseTimer) return
    this.leaseTimer = setInterval(() => this.renewLeases(), HEARTBEAT_MS)
    this.leaseTimer.unref?.()
    this.resumeAuto()
  }

  stop() {
    if (this.leaseTimer) clearInterval(this.leaseTimer)
    this.leaseTimer = null
  }

  _lease() {
    return {
      holder: 'tianshu',
      heartbeatAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + LEASE_MS).toISOString(),
    }
  }

  renewLeases() {
    for (const task of this.taskStore.listAll({ status: 'running' })) {
      this.taskStore.update(task.userId, task.taskId, { lease: this._lease() })
    }
  }

  create(userId, { prompt, brief = null, notify = true, autoResume = false } = {}) {
    const text = String(prompt || '').trim()
    if (!text) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '任务 prompt 不能为空')
    const task = this.taskStore.create(userId, { prompt: text, brief, notify, autoResume })
    this.events.emit(userId, 'task.created', { task })
    this._run(userId, task).catch((err) => {
      this.logger.error?.('[tasks] run failed', err)
    })
    return task
  }

  /** 前台 Run 转后台：创建 Task 投影并观察原 Run。 */
  promote(userId, runId) {
    const run = this.runStore?.get(userId, runId)
    if (!run) throw makeError(ERROR_CODES.RUN_NOT_FOUND, 'Run 不存在')
    if (run.status !== 'running') throw makeError(ERROR_CODES.RUN_ALREADY_FINISHED, 'Run 已结束，无法转后台')
    const active = this.conversation.getActiveRun(userId, runId)
    if (!active) throw makeError(ERROR_CODES.RUN_NOT_FOUND, 'Run 不在本进程执行，无法转后台')

    const task = this.taskStore.create(userId, {
      prompt: active.instruction || run.instruction,
      brief: { promotedFrom: runId, sessionId: run.sessionId },
      notify: true,
      autoResume: false,
    })
    const running = this.taskStore.update(userId, task.taskId, {
      runId,
      status: 'running',
      lease: this._lease(),
    })
    this.events.emit(userId, 'task.promoted', { task: running, runId })
    this.conversation.onRunFinished(runId, (result) => {
      this._finalize(userId, task.taskId, active.instruction || run.instruction, result)
    })
    return running
  }

  /** 手动恢复一个中断/失败的任务（从 prompt 重新执行）。 */
  resume(userId, taskId) {
    const task = this.taskStore.get(userId, taskId)
    if (!task) throw makeError(ERROR_CODES.TASK_NOT_FOUND, '任务不存在')
    if (!['interrupted', 'failed'].includes(task.status)) {
      throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '只有 interrupted/failed 任务可以恢复')
    }
    const queued = this.taskStore.update(userId, taskId, { status: 'queued', error: null, result: null, lease: null })
    this.events.emit(userId, 'task.created', { task: queued })
    this._run(userId, queued).catch((err) => this.logger.error?.('[tasks] resume failed', err))
    return queued
  }

  resumeAuto() {
    for (const task of this.taskStore.listAll({ status: 'interrupted' })) {
      if (!task.autoResume) continue
      try { this.resume(task.userId, task.taskId) } catch (err) {
        this.logger.error?.('[tasks] auto resume failed', task.taskId, err.message)
      }
    }
  }

  async _run(userId, task) {
    const started = this.taskStore.update(userId, task.taskId, {
      status: 'running',
      lease: this._lease(),
    })
    this.events.emit(userId, 'task.running', { task: started })

    const result = await this.conversation.runTurn({
      userId,
      sessionId: 'default',
      text: task.prompt,
      messageId: null,
      sourceDevice: null,
      channel: 'task',
    })
    return this._finalize(userId, task.taskId, task.prompt, result)
  }

  _finalize(userId, taskId, prompt, result) {
    // cancel() marks the task before the aborted Run unwinds. Preserve that
    // terminal state instead of letting the late Run result turn cancellation
    // into a misleading failure.
    const current = this.taskStore.get(userId, taskId)
    const cancelled = current?.status === 'cancelled'
    const status = cancelled ? 'cancelled' : result.ok ? 'completed' : 'failed'
    const next = this.taskStore.update(userId, taskId, {
      runId: result.runId || null,
      status,
      result: cancelled
        ? current.result
        : result.ok
          ? { messageId: result.message?.id || null, text: String(result.message?.text || '').slice(0, 2000) }
          : null,
      error: cancelled ? current.error : result.ok ? null : result.error,
      lease: null,
    })
    const task = this.taskStore.get(userId, taskId)
    // cancel() already emitted task.cancelled synchronously; do not duplicate
    // that event when the aborted Run finishes asynchronously.
    if (status !== 'cancelled') {
      this.events.emit(userId, status === 'completed' ? 'task.finished' : 'task.failed', { task: next })
    }
    if (task?.notify && status !== 'cancelled') {
      this.deliveryStore.enqueue(userId, {
        kind: 'task-result',
        content: status === 'completed'
          ? `任务完成：${prompt.slice(0, 60)}`
          : `任务失败：${prompt.slice(0, 60)}`,
        meta: { taskId, runId: result.runId || null },
      })
    }
    return next
  }

  cancel(userId, taskId) {
    const task = this.taskStore.get(userId, taskId)
    if (!task) return { ok: false, error: 'TASK_NOT_FOUND' }
    if (['completed', 'failed', 'cancelled'].includes(task.status)) {
      return { ok: false, error: 'TASK_ALREADY_FINISHED' }
    }
    const cancelled = task.runId ? this.conversation.cancelRun(userId, task.runId) : false
    const next = this.taskStore.update(userId, taskId, { status: 'cancelled', lease: null })
    this.events.emit(userId, 'task.cancelled', { task: next })
    // A running task can reach this point before _run has stored runId. The
    // task cancellation is still accepted and _finalize will preserve it.
    return { ok: true, cancelled: cancelled || ['queued', 'running'].includes(task.status) }
  }

  list(userId, { status = null, limit = 50 } = {}) {
    return this.taskStore.list(userId, { status, limit })
  }

  get(userId, taskId) {
    return this.taskStore.get(userId, taskId)
  }
}

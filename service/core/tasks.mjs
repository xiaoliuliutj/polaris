/**
 * Task 服务：显式后台任务
 *
 * 当前实现是单进程后台执行；Task 与 Run 1:1。
 * 后续加：promote（前台转后台）、跨设备租约恢复、pause/resume。
 */
import { ERROR_CODES, makeError } from '../../packages/shared/errors.mjs'

export class TaskService {
  constructor({ taskStore, conversation, deliveryStore, events, logger = console }) {
    this.taskStore = taskStore
    this.conversation = conversation
    this.deliveryStore = deliveryStore
    this.events = events
    this.logger = logger
  }

  create(userId, { prompt, brief = null, notify = true } = {}) {
    const text = String(prompt || '').trim()
    if (!text) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '任务 prompt 不能为空')
    const task = this.taskStore.create(userId, { prompt: text, brief, notify })
    this.events.emit(userId, 'task.created', { task })
    this._run(userId, task).catch((err) => {
      this.logger.error?.('[tasks] run failed', err)
    })
    return task
  }

  async _run(userId, task) {
    const started = this.taskStore.update(userId, task.taskId, {
      status: 'running',
      lease: { holder: 'tianshu', heartbeatAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString() },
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

    const status = result.ok ? 'completed' : 'failed'
    const next = this.taskStore.update(userId, task.taskId, {
      runId: result.runId || null,
      status,
      result: result.ok ? { messageId: result.message?.id || null, text: String(result.message?.text || '').slice(0, 2000) } : null,
      error: result.ok ? null : result.error,
      lease: null,
    })
    this.events.emit(userId, status === 'completed' ? 'task.finished' : 'task.failed', { task: next })
    if (task.notify) {
      this.deliveryStore.enqueue(userId, {
        kind: 'task-result',
        content: status === 'completed'
          ? `任务完成：${task.prompt.slice(0, 60)}`
          : `任务失败：${task.prompt.slice(0, 60)}`,
        meta: { taskId: task.taskId, runId: result.runId || null },
      })
    }
    return next
  }

  cancel(userId, taskId) {
    const task = this.taskStore.get(userId, taskId)
    if (!task) return { ok: false, error: 'TASK_NOT_FOUND' }
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
      return { ok: false, error: 'TASK_ALREADY_FINISHED' }
    }
    const cancelled = task.runId ? this.conversation.cancelRun(userId, task.runId) : false
    const next = this.taskStore.update(userId, taskId, { status: 'cancelled', lease: null })
    this.events.emit(userId, 'task.cancelled', { task: next })
    return { ok: true, cancelled: cancelled || task.status === 'queued' }
  }

  list(userId, { status = null, limit = 50 } = {}) {
    return this.taskStore.list(userId, { status, limit })
  }

  get(userId, taskId) {
    return this.taskStore.get(userId, taskId)
  }
}

/**
 * 调度器：日程提醒 + 定时任务
 *
 * 单进程 tick；启动补扫由 nextRunAt/remindAt 的持久化自然完成。
 * 结果走对话回合，再进入投递队列（在线推送 / 离线排队）。
 */
import { ERROR_CODES, toAppError } from '../../packages/shared/errors.mjs'

function short(text, max = 300) {
  const value = String(text || '')
  return value.length > max ? value.slice(0, max) + '…' : value
}

export class Scheduler {
  constructor({ config, auth, scheduleStore, cronStore, deliveryStore, conversation, events, logger = console }) {
    this.config = config
    this.auth = auth
    this.scheduleStore = scheduleStore
    this.cronStore = cronStore
    this.deliveryStore = deliveryStore
    this.conversation = conversation
    this.events = events
    this.logger = logger
    this.timer = null
    this.ticking = false
  }

  start() {
    if (this.timer) return
    const tickMs = Math.max(5000, Number(this.config.scheduler?.tickMs) || 30000)
    this.timer = setInterval(() => { this.tick().catch((err) => this.logger.error?.('[scheduler] tick failed', err)) }, tickMs)
    this.timer.unref?.()
    this.tick().catch(() => {})
    this.logger.log?.(`[scheduler] started tick=${tickMs}ms`)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  _users() {
    return (this.auth.users || []).map((u) => u.id)
  }

  async tick(now = new Date()) {
    if (this.ticking) return
    this.ticking = true
    try {
      for (const userId of this._users()) {
        await this._tickUser(userId, now)
      }
    } finally {
      this.ticking = false
    }
  }

  async _tickUser(userId, now) {
    for (const schedule of this.scheduleStore.dueReminders(userId, now)) {
      this.scheduleStore.markReminded(userId, schedule.id, now)
      const prompt = `[日程提醒] ${schedule.title}\n时间：${schedule.startAt}${schedule.notes ? `\n备注：${schedule.notes}` : ''}`
      this.deliveryStore.enqueue(userId, {
        kind: 'reminder',
        content: `⏰ ${schedule.title}（${schedule.startAt}）`,
        meta: { scheduleId: schedule.id },
      })
      await this._run(userId, prompt, 'reminder', { scheduleId: schedule.id })
      this.flush(userId)
    }

    for (const job of this.cronStore.due(userId, now)) {
      this.cronStore.markRun(userId, job.id, 'running', now)
      const result = await this._run(userId, job.prompt, 'cron', { cronId: job.id })
      const summary = result.ok
        ? short(result.message?.text || '定时任务完成')
        : `${result.error?.code || 'ERROR'}: ${result.error?.message || '定时任务失败'}`
      this.cronStore.markRun(userId, job.id, summary, now)
      this.deliveryStore.enqueue(userId, {
        kind: 'cron-result',
        content: `定时任务「${short(job.prompt, 40)}」：${summary}`,
        meta: { cronId: job.id, runId: result.runId || null },
      })
      this.flush(userId)
    }
  }

  async _run(userId, text, channel, meta = {}) {
    try {
      return await this.conversation.runTurn({
        userId,
        sessionId: 'default',
        text,
        messageId: null,
        sourceDevice: null,
        channel: 'scheduler',
      })
    } catch (err) {
      const appErr = toAppError(err)
      this.logger.error?.('[scheduler] run failed', appErr.code, appErr.message, meta)
      return { ok: false, error: appErr.toJSON() }
    }
  }

  /** 客户端连上时补发离线投递 */
  flush(userId) {
    if (!this.events.hasClients(userId)) return 0
    const pending = this.deliveryStore.pending(userId)
    if (!pending.length) return 0
    for (const item of pending) {
      this.events.emit(userId, 'delivery', { delivery: item })
    }
    this.deliveryStore.markSent(userId, pending.map((i) => i.id))
    return pending.length
  }
}

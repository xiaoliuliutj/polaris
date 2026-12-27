/**
 * 调度器：日程提醒 + 日程完成确认 + 定时任务（含历史留档）
 *
 * 单进程 tick；启动补扫由 nextRunAt/remindAt/nextConfirmAt 的持久化自然完成。
 * 结果走对话回合，再进入投递队列（在线推送 / 离线排队）。
 */
import { ERROR_CODES, toAppError } from '../../packages/shared/errors.mjs'
import { formatUserContextLine } from './user-context.mjs'
import { appendCronRun } from './cron-history.mjs'
import { syncScheduleArchive } from './schedule-archive.mjs'
import { zonedParts } from './tz.mjs'
import { buildMonthlyBrief, previousMonthKey } from './notify-ledger.mjs'
import {
  MAX_CONFIRM_ASKS,
  formatDateTime,
  formatScheduleReminder,
} from './schedule-store.mjs'

function short(text, max = 300) {
  const value = String(text || '')
  return value.length > max ? value.slice(0, max) + '…' : value
}

/** 模型输出只有 [SILENT] 控制标记 / 空文本 → 视为静默跳过 */
export function isSilentOutput(text) {
  const raw = String(text || '').trim()
  if (!raw) return true
  const stripped = raw.replace(/\[SILENT(:[^\]]*)?\]/gi, '').replace(/[「」"'\s]/g, '')
  return !stripped
}

export class Scheduler {
  constructor({ config, auth, scheduleStore, cronStore, deliveryStore, sessionStore = null, conversation, events, memory = null, ledgerStore = null, logger = console }) {
    this.config = config
    this.auth = auth
    this.scheduleStore = scheduleStore
    this.cronStore = cronStore
    this.deliveryStore = deliveryStore
    this.sessionStore = sessionStore
    this.conversation = conversation
    this.events = events
    this.memory = memory
    this.ledgerStore = ledgerStore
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

  _dataDir() {
    return this.scheduleStore?.dataDir || this.config?._dataDir || ''
  }

  _userContextLine(userId, now) {
    try {
      const schedules = this.scheduleStore.list(userId, { includeDone: true, includeCancelled: true })
      return formatUserContextLine(this._dataDir(), userId, { now, schedules }).trim()
    } catch {
      return ''
    }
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
    // ---- 1. 日程提醒 ----
    for (const schedule of this.scheduleStore.dueReminders(userId, now)) {
      this.scheduleStore.markReminded(userId, schedule.id, now)
      const ctxLine = this._userContextLine(userId, now)
      const prompt = [
        formatScheduleReminder(schedule),
        ctxLine,
        '请用符合人设的语气给主人发一条简短提醒（1-3 句，口语化，不用 Markdown）；不要追问是否完成，也不要提“完成确认”。',
      ].filter(Boolean).join('\n')
      this.deliveryStore.enqueue(userId, {
        kind: 'reminder',
        content: `⏰ ${schedule.title}（${schedule.startAt}）`,
        meta: { scheduleId: schedule.id },
      })
      await this._run(userId, prompt, 'reminder', { scheduleId: schedule.id })
      this.flush(userId)
    }

    // ---- 2. 日程完成确认（含固定时间窗自动完成与超时检查） ----
    for (const schedule of this.scheduleStore.dueConfirms(userId, now)) {
      if (schedule.autoComplete) {
        this.scheduleStore.markAutoCompleted(userId, schedule.id, now)
        continue
      }
      if (schedule.status === 'unconfirmed' && (Number(schedule.confirmCount) || 0) >= MAX_CONFIRM_ASKS) {
        const closed = this.scheduleStore.markConfirmTimeout(userId, schedule.id, now)
        if (closed) continue
      }
      const count = Number(schedule.confirmCount) || 0
      const askNo = Math.min(count + 1, MAX_CONFIRM_ASKS)
      const ctxLine = this._userContextLine(userId, now)
      const prompt = [
        '【日程完成确认】到了日程的预计完成时间，先判断这次要不要问主人。',
        `日程：${schedule.title}`,
        `日程 id：${schedule.id}`,
        schedule.expectedDoneAt ? `预计完成：${formatDateTime(schedule.expectedDoneAt)}` : '',
        schedule.notes ? `备注：${schedule.notes}` : '',
        ctxLine,
        '先判断（结合最近对话和备注）：如果你已经知道这件事还没完成——比如主人说过还没做/晚点做/今天或明天做，或备注里写着进度没做完——就不要发“做完了吗”的询问，只输出 [SILENT]（不要附带其他文字），系统会顺延下次检查。',
        `如果主人明确说过新的完成时间、且那个时间还没到，先调用 schedule.update(id="${schedule.id}", expectedDoneAt="新的完成时间") 把预计完成时间改过去（没具体钟点就取当天 22:00），再只输出 [SILENT]。`,
        '如果不确定是否已经完成，就用符合你人设的语气、自然简短地问主人这件事做完了没有（1-2 句，口语化，不用 Markdown，不要列清单）。',
        '不要用「早安」「早上好」「晚安」这类问候语或时段寒暄开头，直接说日程的事。',
        `这是第 ${askNo}/${MAX_CONFIRM_ASKS} 次询问。本轮只负责询问或跳过，不要自己把日程标为完成。`,
        `主人回复时：说做完了/完成了 → 调用 schedule.update(id="${schedule.id}", confirmReply="done")；说没做/还没 → 调用 schedule.update(id="${schedule.id}", confirmReply="not_done")。`,
      ].filter(Boolean).join('\n')
      const result = await this._run(userId, prompt, 'confirm', { scheduleId: schedule.id })
      const rawText = result.ok ? String(result.message?.text || '').trim() : ''
      if (!result.ok || isSilentOutput(rawText)) {
        // 跳过 / 失败：不计询问次数；跳过顺延次日 10:00，失败同样按跳过处理避免刷屏
        this.scheduleStore.markConfirmSkipped(userId, schedule.id, now)
        continue
      }
      const updated = this.scheduleStore.markConfirmAsked(userId, schedule.id, now)
      if (updated) {
        this.deliveryStore.enqueue(userId, {
          kind: 'schedule-confirm',
          content: rawText || `「${schedule.title}」做完了吗？`,
          meta: { scheduleId: schedule.id },
        })
        this.flush(userId)
      }
    }

    // ---- 3. 定时任务 ----
    const jobs = this.cronStore.list(userId)
    const hasIdle = jobs.some((job) => job.enabled && job.schedule?.type === 'idle')
    const lastActivity = hasIdle ? this._lastUserActivity(userId) : null
    for (const job of this.cronStore.due(userId, now, { lastActivity })) {
      this.cronStore.markRun(userId, job.id, 'running', now)
      const result = await this._run(userId, job.prompt, 'cron', { cronId: job.id })
      // 静默结果（[SILENT] / 无正文）不推通知，只在历史里记一条「静默」
      const body = result.ok ? String(result.message?.text || '').trim() : ''
      const silent = result.ok && (!body || isSilentOutput(body))
      const summary = result.ok
        ? (silent ? '（静默）' : short(body))
        : `${result.error?.code || 'ERROR'}: ${result.error?.message || '定时任务失败'}`
      if (job.schedule?.type === 'at') this.cronStore.remove(userId, job.id)
      else this.cronStore.markRun(userId, job.id, summary, now)
      // 历史留档：cron-history.md 摘要 + cron-archive.jsonl 完整请求/响应
      try {
        appendCronRun(this._dataDir(), userId, {
          at: now.toISOString(),
          taskId: job.id,
          task: job.summary || short(job.prompt, 40),
          summary: job.summary || '',
          request: job.prompt,
          response: result.ok ? body : '',
          silent,
          isError: !result.ok,
          runId: result.runId || null,
        })
      } catch (err) {
        this.logger.error?.('[scheduler] 写入定时任务留档失败', err?.message || err)
      }
      if (!silent) {
        this.deliveryStore.enqueue(userId, {
          kind: 'cron-result',
          content: `定时任务「${job.summary || short(job.prompt, 40)}」：${summary}`,
          meta: { cronId: job.id, runId: result.runId || null },
        })
        this.flush(userId)
      }
    }

    // ---- 4. 终态日程归档（长期记忆「日程」区 / 日程历史，并从日程表移出） ----
    try {
      syncScheduleArchive({
        scheduleStore: this.scheduleStore,
        memory: this.memory,
        dataDir: this._dataDir(),
      }, userId, { now })
    } catch (err) {
      this.logger.error?.('[scheduler] 日程归档失败', err?.message || err)
    }

    // ---- 5. 账本月报：每月 1 号 10:00 之后发上个月账单简报（每月一次；上月没账目就跳过） ----
    try {
      this.checkLedgerMonthlyBrief(userId, now)
    } catch (err) {
      this.logger.error?.('[scheduler] 账本月报失败', err?.message || err)
    }
  }

  /**
   * 每月 1 号 10:00 之后发上月账单简报（每月一次；上月没账目就跳过）。
   * 状态存在账本 lastBriefMonth 字段里，重启/多 tick 不会重复发。
   */
  checkLedgerMonthlyBrief(userId, now = new Date()) {
    if (!this.ledgerStore) return false
    const tz = this.config?.scheduler?.timezone || 'Asia/Shanghai'
    const p = zonedParts(now, tz)
    if (p.day !== 1 || p.hour < 10) return false
    const prevMonth = previousMonthKey(this.ledgerStore, now)
    const ledger = this.ledgerStore.read(userId)
    if (ledger.lastBriefMonth === prevMonth) return false
    const brief = buildMonthlyBrief(this.ledgerStore, userId, prevMonth)
    ledger.lastBriefMonth = prevMonth
    this.ledgerStore.write(userId, ledger)
    if (!brief) return false
    this.deliveryStore.enqueue(userId, {
      kind: 'ledger-monthly',
      content: brief.text,
      meta: { month: prevMonth },
    })
    this.flush(userId)
    return true
  }

  /** 最近一次用户消息时间（毫秒）：空闲触发据此判断「多久没互动」；只看用户消息，不算定时任务自己发的 */
  _lastUserActivity(userId) {
    if (!this.sessionStore) return null
    let latest = 0
    for (const session of this.sessionStore.list(userId)) {
      const rows = this.sessionStore.history(userId, session.id, { limit: 0 })
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (rows[i].type !== 'user') continue
        const t = Date.parse(rows[i].timestamp)
        if (Number.isFinite(t) && t > latest) latest = t
        break
      }
    }
    return latest || null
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

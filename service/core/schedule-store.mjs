/**
 * 日程存储
 *
 * 文件：data/users/<uid>/schedules.json
 * 结构：{ id, title, startAt, remindBeforeMinutes, remindAt, remindedAt, status, priority, notes, outcome,
 *         estimatedMinutes, expectedDoneAt, autoComplete, confirmCount, confirmSkipCount,
 *         lastConfirmAt, nextConfirmAt, confirmSource, confirmStoppedAt, doneAt, createdAt, updatedAt }
 * 状态：pending / unconfirmed / done / cancelled
 *
 * 状态流转：
 *   pending → (到 expectedDoneAt 询问) → unconfirmed → 用户确认 → done（confirmSource=user）
 *   到点确认时已知还没完成 → 跳过不发问，顺延次日 10:00；连续跳过 3 次停止询问（confirmSource=skipped）
 *   unconfirmed 按 4h / 12h 间隔再问；第 3 次后 24h 仍无回复 → done（confirmSource=timeout）
 *   固定时间窗（autoComplete=true）→ 到 expectedDoneAt 直接 done（confirmSource=auto，不询问）
 *   用户明确说没做且问满 3 次 → 停在 unconfirmed 并停止询问（confirmSource=not-done）
 */
import path from 'node:path'
import { userDir, ensureUserDirs } from './paths.mjs'
import { readJson, writeJson } from './json-store.mjs'
import { newId } from '../../packages/shared/ids.mjs'
import { parseLocalDateTime, zonedParts, zonedToInstant } from './tz.mjs'

export const MAX_CONFIRM_ASKS = 3
export const MAX_CONFIRM_SKIPS = 3
export const DEFAULT_ESTIMATED_MINUTES = 60
export const CONFIRM_INTERVAL_AFTER_ASK_MS = [4 * 3600_000, 12 * 3600_000]
export const CONFIRM_TIMEOUT_AFTER_LAST_ASK_MS = 24 * 3600_000
export const REMINDER_CONFIRM_COOLDOWN_MS = 30 * 60_000
const CONFIRM_QUIET_START = 23
const CONFIRM_QUIET_END_HOUR = 8
const CONFIRM_QUIET_END_MINUTE = 30
const CONFIRM_SKIP_DEFER_HOUR = 10

const MAX_ESTIMATE_MINUTES = 30 * 24 * 60
const STATUSES = new Set(['pending', 'unconfirmed', 'done', 'cancelled'])
const PRIORITIES = new Set(['low', 'normal', 'high'])

function nowIso() {
  return new Date().toISOString()
}

/** 询问落在 23:00–08:30 就顺延到 08:30，避免半夜追问 */
function shiftOutOfQuietHours(ms, timezone = 'Asia/Shanghai') {
  const parts = zonedParts(new Date(ms), timezone)
  const minutesOfDay = parts.hour * 60 + parts.minute
  const quietEndMinutes = CONFIRM_QUIET_END_HOUR * 60 + CONFIRM_QUIET_END_MINUTE
  if (minutesOfDay >= CONFIRM_QUIET_START * 60) {
    const nextDay = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1))
    return zonedToInstant({
      year: nextDay.getUTCFullYear(),
      month: nextDay.getUTCMonth() + 1,
      day: nextDay.getUTCDate(),
      hour: CONFIRM_QUIET_END_HOUR,
      minute: CONFIRM_QUIET_END_MINUTE,
    }, timezone).getTime()
  }
  if (minutesOfDay < quietEndMinutes) {
    return zonedToInstant({
      year: parts.year,
      month: parts.month,
      day: parts.day,
      hour: CONFIRM_QUIET_END_HOUR,
      minute: CONFIRM_QUIET_END_MINUTE,
    }, timezone).getTime()
  }
  return ms
}

/** 首次确认询问时间（毫秒）：max(预计完成时间, 提醒时间 + 30 分钟冷却)，再避开 23:00–08:30。autoComplete 直接在 expectedDoneAt 触发。 */
export function computeFirstConfirmAtMs(schedule, timezone = 'Asia/Shanghai') {
  if (!schedule) return null
  const start = Date.parse(schedule.startAt)
  if (!Number.isFinite(start)) return null
  let expected = Date.parse(schedule.expectedDoneAt || '')
  if (!Number.isFinite(expected)) {
    const est = Number(schedule.estimatedMinutes) > 0 ? Number(schedule.estimatedMinutes) : DEFAULT_ESTIMATED_MINUTES
    expected = start + est * 60_000
  }
  if (schedule.autoComplete) return expected
  const remindAt = start - (Number(schedule.remindBeforeMinutes) || 0) * 60_000
  const at = Math.max(expected, remindAt + REMINDER_CONFIRM_COOLDOWN_MS)
  return shiftOutOfQuietHours(at, timezone)
}

/** 一次询问后的下次触发时间：confirmCount=1 → +4h；=2 → +12h；>=3 → +24h（超时检查） */
export function computeNextConfirmAtMs(schedule, nowMs = Date.now(), timezone = 'Asia/Shanghai') {
  const count = Number(schedule?.confirmCount) || 0
  if (count >= MAX_CONFIRM_ASKS) return nowMs + CONFIRM_TIMEOUT_AFTER_LAST_ASK_MS
  const idx = Math.max(0, Math.min(CONFIRM_INTERVAL_AFTER_ASK_MS.length - 1, count - 1))
  return shiftOutOfQuietHours(nowMs + CONFIRM_INTERVAL_AFTER_ASK_MS[idx], timezone)
}

/** 已知还没完成被跳过后的下次确认：次日 10:00 */
export function computeSkippedConfirmAtMs(nowMs = Date.now(), timezone = 'Asia/Shanghai') {
  const parts = zonedParts(new Date(nowMs), timezone)
  const nextDay = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1))
  return zonedToInstant({
    year: nextDay.getUTCFullYear(),
    month: nextDay.getUTCMonth() + 1,
    day: nextDay.getUTCDate(),
    hour: CONFIRM_SKIP_DEFER_HOUR,
  }, timezone).getTime()
}

function normalizeEstimatedMinutes(value) {
  if (value === undefined || value === null || value === '') return null
  const minutes = Number(value)
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_ESTIMATE_MINUTES) {
    throw new Error(`预计耗时必须是 1-${MAX_ESTIMATE_MINUTES} 的整数分钟`)
  }
  return minutes
}

function defaultExpectedDoneAt(startAt, estimatedMinutes) {
  const est = estimatedMinutes || DEFAULT_ESTIMATED_MINUTES
  return {
    expectedDoneAt: new Date(Date.parse(startAt) + est * 60_000).toISOString(),
    estimatedMinutes: est,
  }
}

/** 兼容旧数据与补齐派生字段（不写盘，只返回规范化对象） */
function normalizeSchedule(raw, timezone = 'Asia/Shanghai') {
  const item = { ...raw }
  const startMs = Date.parse(item.startAt)
  const est = normalizeEstimatedMinutes(item.estimatedMinutes) || null
  let expected = item.expectedDoneAt || null
  if (!expected && Number.isFinite(startMs)) {
    expected = new Date(startMs + (est || DEFAULT_ESTIMATED_MINUTES) * 60_000).toISOString()
  }
  item.status = STATUSES.has(item.status) ? item.status : 'pending'
  item.priority = PRIORITIES.has(item.priority) ? item.priority : 'normal'
  item.notes = typeof item.notes === 'string' ? item.notes : ''
  item.outcome = typeof item.outcome === 'string' ? item.outcome : ''
  item.doneAt = item.doneAt || null
  item.estimatedMinutes = est || (Number.isFinite(Date.parse(expected || '')) && Number.isFinite(startMs)
    ? Math.max(1, Math.round((Date.parse(expected) - startMs) / 60_000))
    : DEFAULT_ESTIMATED_MINUTES)
  item.expectedDoneAt = expected
  item.autoComplete = !!item.autoComplete
  item.confirmCount = Math.max(0, Number(item.confirmCount) || 0)
  item.confirmSkipCount = Math.max(0, Number(item.confirmSkipCount) || 0)
  item.lastConfirmAt = item.lastConfirmAt || null
  item.confirmSource = typeof item.confirmSource === 'string' ? item.confirmSource : ''
  item.confirmStoppedAt = item.confirmStoppedAt || null
  item.nextConfirmAt = item.nextConfirmAt || null
  if (['pending', 'unconfirmed'].includes(item.status) && !item.confirmStoppedAt && !item.nextConfirmAt) {
    const first = computeFirstConfirmAtMs(item, timezone)
    item.nextConfirmAt = first ? new Date(first).toISOString() : null
  }
  if (item.status === 'done' || item.status === 'cancelled') item.nextConfirmAt = null
  return item
}

export class ScheduleStore {
  constructor(dataDir, { timezone = 'Asia/Shanghai' } = {}) {
    this.dataDir = dataDir
    this.timezone = timezone
  }

  /** 无时区的本地时间（YYYY-MM-DD HH:mm）按配置时区解释；带时区的 ISO 按绝对时刻 */
  _parseDate(value, field) {
    const date = parseLocalDateTime(value, this.timezone)
    if (Number.isNaN(date.getTime())) throw new Error(`${field} 不是合法时间`)
    return date
  }

  _file(userId) {
    ensureUserDirs(this.dataDir, userId)
    return path.join(userDir(this.dataDir, userId), 'schedules.json')
  }

  _read(userId) {
    const data = readJson(this._file(userId), { version: 1, items: [] })
    const items = Array.isArray(data.items) ? data.items : []
    return { version: 1, items: items.map((item) => normalizeSchedule(item, this.timezone)) }
  }

  _write(userId, data) {
    writeJson(this._file(userId), data)
  }

  list(userId, { includeDone = false, includeCancelled = false } = {}) {
    return this._read(userId).items.filter((item) => {
      if (!includeDone && item.status === 'done') return false
      if (!includeCancelled && item.status === 'cancelled') return false
      if (!includeDone && item.status === 'unconfirmed' && item.confirmStoppedAt) return false
      return true
    })
  }

  get(userId, id) {
    return this._read(userId).items.find((item) => item.id === id) || null
  }

  create(userId, {
    title,
    startAt,
    remindBeforeMinutes = 0,
    notes = '',
    priority = 'normal',
    estimatedMinutes,
    expectedDoneAt,
    autoComplete = false,
    source = 'manual',
  } = {}) {
    const name = String(title || '').trim()
    if (!name) throw new Error('日程标题不能为空')
    const start = this._parseDate(startAt, 'startAt')
    const before = Math.max(0, Math.min(Number(remindBeforeMinutes) || 0, 10080))
    let est = normalizeEstimatedMinutes(estimatedMinutes)
    let expected
    if (expectedDoneAt !== undefined && expectedDoneAt !== null && expectedDoneAt !== '') {
      const parsed = this._parseDate(expectedDoneAt, 'expectedDoneAt')
      expected = parsed.toISOString()
      if (parsed.getTime() < start.getTime()) {
        const fallback = defaultExpectedDoneAt(start.toISOString(), est)
        expected = fallback.expectedDoneAt
        est = fallback.estimatedMinutes
      } else if (!est) {
        est = Math.max(1, Math.round((parsed.getTime() - start.getTime()) / 60_000))
      }
    } else {
      const fallback = defaultExpectedDoneAt(start.toISOString(), est)
      expected = fallback.expectedDoneAt
      est = fallback.estimatedMinutes
    }
    const item = {
      id: newId('sch'),
      title: name,
      startAt: start.toISOString(),
      remindBeforeMinutes: before,
      remindAt: new Date(start.getTime() - before * 60000).toISOString(),
      remindedAt: null,
      status: 'pending',
      priority: PRIORITIES.has(priority) ? priority : 'normal',
      notes: String(notes || ''),
      outcome: '',
      doneAt: null,
      source: String(source || 'manual').slice(0, 40),
      estimatedMinutes: est,
      expectedDoneAt: expected,
      autoComplete: !!autoComplete,
      confirmCount: 0,
      confirmSkipCount: 0,
      lastConfirmAt: null,
      nextConfirmAt: null,
      confirmSource: '',
      confirmStoppedAt: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }
    const first = computeFirstConfirmAtMs(item, this.timezone)
    item.nextConfirmAt = first ? new Date(first).toISOString() : null
    const data = this._read(userId)
    data.items.push(item)
    this._write(userId, data)
    return item
  }

  update(userId, id, patch = {}) {
    const data = this._read(userId)
    const item = data.items.find((row) => row.id === id)
    if (!item) return null
    const now = new Date()
    const nowText = now.toISOString()

    if (patch.title !== undefined) item.title = String(patch.title).trim()
    if (patch.remindedAt !== undefined) item.remindedAt = patch.remindedAt || null
    if (patch.notes !== undefined) item.notes = String(patch.notes)
    if (patch.priority !== undefined) item.priority = PRIORITIES.has(patch.priority) ? patch.priority : 'normal'
    if (patch.outcome !== undefined) item.outcome = String(patch.outcome || '').trim().slice(0, 500)

    let startChanged = false
    if (patch.startAt !== undefined) {
      const start = this._parseDate(patch.startAt, 'startAt')
      if (start.toISOString() !== item.startAt) startChanged = true
      item.startAt = start.toISOString()
      item.remindedAt = null
    }
    if (patch.remindBeforeMinutes !== undefined) {
      item.remindBeforeMinutes = Math.max(0, Math.min(Number(patch.remindBeforeMinutes) || 0, 10080))
      item.remindAt = new Date(new Date(item.startAt).getTime() - item.remindBeforeMinutes * 60000).toISOString()
      item.remindedAt = null
    }

    let timingChanged = startChanged
    if (patch.estimatedMinutes !== undefined || patch.expectedDoneAt !== undefined) timingChanged = true
    if (patch.autoComplete !== undefined && !!patch.autoComplete !== !!item.autoComplete) {
      item.autoComplete = !!patch.autoComplete
      timingChanged = true
    }
    if (timingChanged) {
      let est = patch.estimatedMinutes !== undefined ? normalizeEstimatedMinutes(patch.estimatedMinutes) : item.estimatedMinutes
      let expected = item.expectedDoneAt
      if (patch.expectedDoneAt !== undefined && patch.expectedDoneAt !== null && patch.expectedDoneAt !== '') {
        const parsed = this._parseDate(patch.expectedDoneAt, 'expectedDoneAt')
        expected = parsed.toISOString()
        if (patch.estimatedMinutes === undefined) {
          const delta = parsed.getTime() - Date.parse(item.startAt)
          if (delta > 0) est = Math.max(1, Math.round(delta / 60_000))
        }
      } else {
        const fallback = defaultExpectedDoneAt(item.startAt, est)
        expected = fallback.expectedDoneAt
        est = fallback.estimatedMinutes
      }
      if (Date.parse(expected) < Date.parse(item.startAt)) {
        const fallback = defaultExpectedDoneAt(item.startAt, est)
        expected = fallback.expectedDoneAt
        est = fallback.estimatedMinutes
      }
      item.estimatedMinutes = est
      item.expectedDoneAt = expected
    }

    const reply = patch.confirmReply !== undefined ? String(patch.confirmReply || '').trim() : ''
    if (reply && !['done', 'not_done'].includes(reply)) throw new Error('confirmReply 只能是 done 或 not_done')

    if (reply === 'done') {
      item.status = 'done'
      item.doneAt = nowText
      item.confirmSource = 'user'
      item.nextConfirmAt = null
      item.confirmStoppedAt = null
    } else if (reply === 'not_done') {
      if (['pending', 'unconfirmed'].includes(item.status) && (Number(item.confirmCount) || 0) >= MAX_CONFIRM_ASKS) {
        item.status = 'unconfirmed'
        item.confirmSource = 'not-done'
        item.confirmStoppedAt = nowText
        item.nextConfirmAt = null
      }
    } else if (patch.status !== undefined) {
      const status = String(patch.status || '').trim()
      if (!STATUSES.has(status)) throw new Error('status 只能是 pending / unconfirmed / done / cancelled')
      const prevStatus = item.status
      item.status = status
      if (status === 'pending') {
        item.doneAt = null
        if (prevStatus !== 'pending') {
          item.confirmCount = 0
          item.confirmSkipCount = 0
          item.lastConfirmAt = null
          item.confirmSource = ''
          item.confirmStoppedAt = null
          item.nextConfirmAt = null
        }
      } else if (status === 'done') {
        item.doneAt = nowText
        if (item.confirmSource !== 'timeout') item.confirmSource = 'user'
        item.nextConfirmAt = null
        item.confirmStoppedAt = null
      } else if (status === 'cancelled') {
        item.doneAt = nowText
        item.nextConfirmAt = null
      }
    }

    if (timingChanged && ['pending', 'unconfirmed'].includes(item.status)) {
      item.status = 'pending'
      item.doneAt = null
      item.confirmCount = 0
      item.confirmSkipCount = 0
      item.lastConfirmAt = null
      item.confirmSource = ''
      item.confirmStoppedAt = null
      item.nextConfirmAt = null
    }

    if (['pending', 'unconfirmed'].includes(item.status) && !item.confirmStoppedAt) {
      if (timingChanged || !item.nextConfirmAt) {
        const deferredBySkip = !timingChanged && (Number(item.confirmSkipCount) || 0) > 0 && !!item.nextConfirmAt
        if (!deferredBySkip) {
          const first = computeFirstConfirmAtMs(item, this.timezone)
          item.nextConfirmAt = first ? new Date(first).toISOString() : null
        }
      }
    } else {
      item.nextConfirmAt = null
    }
    item.updatedAt = nowText
    this._write(userId, data)
    return item
  }

  markDone(userId, id, outcome = '') {
    return this.update(userId, id, { status: 'done', outcome })
  }

  cancel(userId, id) {
    return this.update(userId, id, { status: 'cancelled' })
  }

  delete(userId, id) {
    const data = this._read(userId)
    const before = data.items.length
    data.items = data.items.filter((item) => item.id !== id)
    if (data.items.length === before) return false
    this._write(userId, data)
    return true
  }

  dueReminders(userId, now = new Date()) {
    return this._read(userId).items.filter((item) => (
      item.status === 'pending' &&
      !item.remindedAt &&
      new Date(item.remindAt).getTime() <= now.getTime()
    ))
  }

  markReminded(userId, id, at = new Date()) {
    return this.update(userId, id, { remindedAt: at.toISOString() })
  }

  /** 到点该处理的完成确认（含 autoComplete 自动完成与超时检查） */
  dueConfirms(userId, now = new Date()) {
    const nowMs = now.getTime()
    return this._read(userId).items.filter((item) => {
      if (!['pending', 'unconfirmed'].includes(item.status)) return false
      if (item.confirmStoppedAt) return false
      const at = Date.parse(item.nextConfirmAt || '')
      return Number.isFinite(at) && at <= nowMs
    })
  }

  markAutoCompleted(userId, id, now = new Date()) {
    const data = this._read(userId)
    const item = data.items.find((row) => row.id === id)
    if (!item || !['pending', 'unconfirmed'].includes(item.status) || !item.autoComplete) return null
    const iso = now.toISOString()
    item.status = 'done'
    item.doneAt = iso
    item.confirmSource = 'auto'
    item.nextConfirmAt = null
    item.confirmStoppedAt = null
    item.updatedAt = iso
    if (!item.outcome) item.outcome = '固定时间窗日程，到结束时间自动完成'
    this._write(userId, data)
    return item
  }

  markConfirmAsked(userId, id, now = new Date()) {
    const data = this._read(userId)
    const item = data.items.find((row) => row.id === id)
    if (!item || !['pending', 'unconfirmed'].includes(item.status)) return null
    if (item.confirmStoppedAt || item.confirmSource === 'legacy') return null
    if ((Number(item.confirmCount) || 0) >= MAX_CONFIRM_ASKS) return null
    const plannedAt = Date.parse(item.nextConfirmAt || '')
    if (Number.isFinite(plannedAt) && now.getTime() + 60_000 < plannedAt) return null
    const iso = now.toISOString()
    item.status = 'unconfirmed'
    item.confirmCount = (Number(item.confirmCount) || 0) + 1
    item.confirmSkipCount = 0
    item.lastConfirmAt = iso
    item.nextConfirmAt = new Date(computeNextConfirmAtMs(item, now.getTime(), this.timezone)).toISOString()
    item.updatedAt = iso
    this._write(userId, data)
    return item
  }

  markConfirmSkipped(userId, id, now = new Date()) {
    const data = this._read(userId)
    const item = data.items.find((row) => row.id === id)
    if (!item || !['pending', 'unconfirmed'].includes(item.status)) return null
    if (item.confirmStoppedAt || item.confirmSource === 'legacy') return null
    const plannedAt = Date.parse(item.nextConfirmAt || '')
    if (Number.isFinite(plannedAt) && plannedAt > now.getTime() + 60_000) return null
    const iso = now.toISOString()
    item.status = 'unconfirmed'
    item.confirmSkipCount = (Number(item.confirmSkipCount) || 0) + 1
    item.updatedAt = iso
    if (item.confirmSkipCount >= MAX_CONFIRM_SKIPS) {
      item.confirmStoppedAt = iso
      item.confirmSource = 'skipped'
      item.nextConfirmAt = null
      if (!item.outcome) item.outcome = `连续 ${MAX_CONFIRM_SKIPS} 次到点确认时已知未完成，已停止询问`
    } else {
      item.nextConfirmAt = new Date(computeSkippedConfirmAtMs(now.getTime(), this.timezone)).toISOString()
    }
    this._write(userId, data)
    return item
  }

  markConfirmTimeout(userId, id, now = new Date()) {
    const data = this._read(userId)
    const item = data.items.find((row) => row.id === id)
    if (!item || item.status !== 'unconfirmed' || item.confirmStoppedAt) return null
    if (item.confirmSource && item.confirmSource !== '') return null
    if ((Number(item.confirmCount) || 0) < MAX_CONFIRM_ASKS) return null
    const nextAt = Date.parse(item.nextConfirmAt || '')
    if (!Number.isFinite(nextAt) || now.getTime() < nextAt) return null
    const iso = now.toISOString()
    item.status = 'done'
    item.doneAt = iso
    item.confirmSource = 'timeout'
    item.nextConfirmAt = null
    item.updatedAt = iso
    if (!item.outcome) item.outcome = `多次询问未回复（${MAX_CONFIRM_ASKS} 次），按规则视为完成`
    this._write(userId, data)
    return item
  }
}

export function formatDateTime(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function formatAdvance(minutes = 0) {
  if (!minutes) return '准时'
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60
  return [days ? `${days}天` : '', hours ? `${hours}小时` : '', mins ? `${mins}分钟` : ''].filter(Boolean).join('') + '前'
}

export function formatScheduleLine(item, index = 0) {
  let status
  if (item.status === 'done') {
    const sourceNote = item.confirmSource === 'timeout'
      ? '｜按规则视为完成'
      : (item.confirmSource === 'auto' ? '｜固定时间窗，到点自动完成' : '')
    status = `已完成${item.doneAt ? `（${formatDateTime(item.doneAt)}）` : ''}${sourceNote}`
  } else if (item.status === 'cancelled') {
    status = '已取消'
  } else if (item.status === 'unconfirmed') {
    const count = Number(item.confirmCount) || 0
    const skipCount = Number(item.confirmSkipCount) || 0
    const parts = [`已询问 ${count}/${MAX_CONFIRM_ASKS} 次`]
    if (skipCount > 0) parts.push(`已跳过 ${skipCount} 次`)
    if (item.confirmStoppedAt) parts.push(item.confirmSource === 'legacy' ? '旧版遗留，已停止询问' : '已停止询问')
    else if (item.nextConfirmAt) parts.push(`下次询问：${formatDateTime(item.nextConfirmAt)}`)
    status = `未确定（${parts.join('，')}）`
  } else {
    status = item.remindedAt ? '已提醒，待完成' : '待提醒'
  }
  const priority = item.priority && item.priority !== 'normal'
    ? `｜优先级：${item.priority === 'high' ? '高' : '低'}`
    : ''
  const expectLine = item.expectedDoneAt
    ? `\n   预计完成：${formatDateTime(item.expectedDoneAt)}${item.autoComplete ? '（固定时间窗，到点自动完成）' : (item.estimatedMinutes ? `（预计耗时 ${item.estimatedMinutes} 分钟）` : '')}`
    : ''
  const notes = item.notes ? `\n   ${item.notes}` : ''
  const outcome = item.outcome ? `\n   结果：${item.outcome}` : ''
  return `${index + 1}. ${item.title}\n   时间：${formatDateTime(item.startAt)}｜提前：${formatAdvance(item.remindBeforeMinutes)}｜${status}${priority}${expectLine}\n   id: ${item.id}${notes}${outcome}`
}

export function formatScheduleReminder(item) {
  return [
    `[日程提醒] ${item.title}`,
    `时间：${formatDateTime(item.startAt)}`,
    item.notes ? `备注：${item.notes}` : '',
  ].filter(Boolean).join('\n')
}

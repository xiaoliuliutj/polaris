/**
 * 日程存储
 *
 * { id, title, startAt, remindBeforeMinutes, remindAt, status, notes, outcome, remindedAt }
 * 状态：pending / done / cancelled
 */
import path from 'node:path'
import { userDir, ensureUserDirs } from './paths.mjs'
import { readJson, writeJson } from './json-store.mjs'
import { newId } from '../../packages/shared/ids.mjs'
import { parseLocalDateTime } from './tz.mjs'

function nowIso() {
  return new Date().toISOString()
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
    return Array.isArray(data.items) ? data : { version: 1, items: [] }
  }

  _write(userId, data) {
    writeJson(this._file(userId), data)
  }

  list(userId, { includeDone = false, includeCancelled = false } = {}) {
    return this._read(userId).items.filter((item) => {
      if (!includeDone && item.status === 'done') return false
      if (!includeCancelled && item.status === 'cancelled') return false
      return true
    })
  }

  get(userId, id) {
    return this._read(userId).items.find((item) => item.id === id) || null
  }

  create(userId, { title, startAt, remindBeforeMinutes = 0, notes = '', priority = 'normal' } = {}) {
    const name = String(title || '').trim()
    if (!name) throw new Error('日程标题不能为空')
    const start = this._parseDate(startAt, 'startAt')
    const before = Math.max(0, Math.min(Number(remindBeforeMinutes) || 0, 10080))
    const item = {
      id: newId('sch'),
      title: name,
      startAt: start.toISOString(),
      remindBeforeMinutes: before,
      remindAt: new Date(start.getTime() - before * 60000).toISOString(),
      status: 'pending',
      priority,
      notes: String(notes || ''),
      outcome: '',
      remindedAt: null,
      createdAt: nowIso(),
    }
    const data = this._read(userId)
    data.items.push(item)
    this._write(userId, data)
    return item
  }

  update(userId, id, patch = {}) {
    const data = this._read(userId)
    const item = data.items.find((row) => row.id === id)
    if (!item) return null
    if (patch.title !== undefined) item.title = String(patch.title).trim()
    if (patch.startAt !== undefined) {
      const start = this._parseDate(patch.startAt, 'startAt')
      item.startAt = start.toISOString()
      item.remindAt = new Date(start.getTime() - (item.remindBeforeMinutes || 0) * 60000).toISOString()
      item.remindedAt = null
    }
    if (patch.remindBeforeMinutes !== undefined) {
      item.remindBeforeMinutes = Math.max(0, Math.min(Number(patch.remindBeforeMinutes) || 0, 10080))
      item.remindAt = new Date(new Date(item.startAt).getTime() - item.remindBeforeMinutes * 60000).toISOString()
      item.remindedAt = null
    }
    if (patch.notes !== undefined) item.notes = String(patch.notes)
    if (patch.outcome !== undefined) item.outcome = String(patch.outcome)
    if (patch.priority !== undefined) item.priority = String(patch.priority || 'normal')
    if (patch.status !== undefined) item.status = patch.status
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
}

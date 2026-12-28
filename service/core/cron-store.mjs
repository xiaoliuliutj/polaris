/**
 * 定时任务存储
 *
 * schedule.type 取值：
 *   { type:'daily', hour, minute }
 *   { type:'weekly', dayOfWeek, hour, minute }
 *   { type:'monthly', dayOfMonth, hour, minute }   // 当月没有该日则落在月末
 *   { type:'hourly', minute }                      // 每小时第 minute 分
 *   { type:'every', minutes }
 *   { type:'at', at }                              // 一次性（毫秒时间戳），执行后删除
 *   { type:'dailyRandom', kind }                   // 'wake' 07:00-08:00 / 'sleep-start' 23:00-23:30 随机
 *   { type:'idle', idleHours, refireHours?, quietHours? } // 空闲触发：最近用户互动后空闲 idleHours 小时触发
 */
import path from 'node:path'
import { userDir, ensureUserDirs } from './paths.mjs'
import { readJson, writeJson } from './json-store.mjs'
import { newId } from '../../packages/shared/ids.mjs'
import { cronNextRun } from './tz.mjs'

const HOUR_MS = 3600_000
/** 一次性任务错过多久就不再补发（服务停机期间过期的直接丢弃） */
const AT_EXPIRE_MS = 2 * HOUR_MS

export const SCHEDULE_TYPES = ['daily', 'weekly', 'every', 'hourly', 'monthly', 'at', 'dailyRandom', 'idle']

function nowIso() {
  return new Date().toISOString()
}

function intField(value, min, max, label) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label}需为 ${min}-${max} 的整数`)
  return n
}

function parseQuietHours(value) {
  if (!value || typeof value !== 'object') return null
  const start = Number(value.start)
  const end = Number(value.end)
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > 23 || end < 0 || end > 23) return null
  return { start, end }
}

/** 校验并归一 schedule；非法时抛出带说明的 Error */
export function normalizeSchedule(input) {
  const s = input && typeof input === 'object' ? input : {}
  const type = s.type
  if (!SCHEDULE_TYPES.includes(type)) throw new Error(`schedule.type 必须是 ${SCHEDULE_TYPES.join(' | ')}`)
  if (type === 'daily') {
    return { type, hour: intField(s.hour, 0, 23, '小时'), minute: intField(s.minute, 0, 59, '分钟') }
  }
  if (type === 'weekly') {
    return {
      type,
      dayOfWeek: intField(s.dayOfWeek, 0, 6, '星期'),
      hour: intField(s.hour, 0, 23, '小时'),
      minute: intField(s.minute, 0, 59, '分钟'),
    }
  }
  if (type === 'monthly') {
    return {
      type,
      dayOfMonth: intField(s.dayOfMonth, 1, 31, '每月几号'),
      hour: intField(s.hour, 0, 23, '小时'),
      minute: intField(s.minute, 0, 59, '分钟'),
    }
  }
  if (type === 'hourly') {
    const out = { type, minute: intField(s.minute, 0, 59, '分钟') }
    const quiet = parseQuietHours(s.quietHours)
    if (quiet) out.quietHours = quiet
    return out
  }
  if (type === 'every') {
    const out = { type, minutes: Math.max(1, Math.trunc(Number(s.minutes) || 60)) }
    const quiet = parseQuietHours(s.quietHours)
    if (quiet) out.quietHours = quiet
    return out
  }
  if (type === 'at') {
    const ms = Number(s.at)
    if (!Number.isFinite(ms)) throw new Error('一次性时间 at 必须是毫秒时间戳')
    return { type, at: ms }
  }
  if (type === 'dailyRandom') {
    if (s.kind !== 'wake' && s.kind !== 'sleep-start') throw new Error('dailyRandom.kind 必须是 wake | sleep-start')
    return { type, kind: s.kind }
  }
  // idle
  const idleHours = Number(s.idleHours)
  if (!Number.isFinite(idleHours) || idleHours < 0.5) throw new Error('空闲小时数至少 0.5')
  const out = { type, idleHours }
  if (s.refireHours !== undefined && s.refireHours !== null && s.refireHours !== '') {
    const refireHours = Number(s.refireHours)
    if (!Number.isFinite(refireHours) || refireHours < 1) throw new Error('再次触发间隔至少 1 小时')
    out.refireHours = refireHours
  }
  const quiet = parseQuietHours(s.quietHours)
  if (quiet) out.quietHours = quiet
  return out
}

/** 是否处于安静时段（支持跨午夜，如 { start: 22, end: 8 }） */
export function inQuietHours(quiet, date = new Date()) {
  if (!quiet || quiet.start === undefined || quiet.end === undefined) return false
  const h = date.getHours()
  if (quiet.start === quiet.end) return false
  if (quiet.start < quiet.end) return h >= quiet.start && h < quiet.end
  return h >= quiet.start || h < quiet.end
}

/** 下一次触发时刻：按配置时区（IANA 名称）解释；idle 无固定时刻返回 null */
export function computeNextRun(schedule, from = new Date(), timezone = 'Asia/Shanghai') {
  return cronNextRun(schedule, from, timezone)
}

export class CronStore {
  constructor(dataDir, { timezone = 'Asia/Shanghai' } = {}) {
    this.dataDir = dataDir
    this.timezone = timezone
  }

  _file(userId) {
    ensureUserDirs(this.dataDir, userId)
    return path.join(userDir(this.dataDir, userId), 'cron.json')
  }

  _read(userId) {
    const data = readJson(this._file(userId), { version: 1, items: [] })
    return Array.isArray(data.items) ? data : { version: 1, items: [] }
  }

  _write(userId, data) {
    writeJson(this._file(userId), data)
  }

  list(userId) {
    return this._read(userId).items
  }

  get(userId, id) {
    return this._read(userId).items.find((item) => item.id === id) || null
  }

  create(userId, { id = null, prompt, summary = '', schedule, enabled = true } = {}) {
    const text = String(prompt || '').trim()
    if (!text) throw new Error('定时任务 prompt 不能为空')
    const normalized = normalizeSchedule(schedule)
    const item = {
      id: id || newId('cron'),
      prompt: text,
      summary: String(summary || '').trim().slice(0, 80),
      enabled: !!enabled,
      schedule: normalized,
      nextRunAt: computeNextRun(normalized, new Date(), this.timezone),
      lastRunAt: null,
      lastResult: null,
      createdAt: nowIso(),
    }
    const data = this._read(userId)
    if (data.items.some((row) => row.id === item.id)) throw new Error('任务 ID 已存在')
    data.items.push(item)
    this._write(userId, data)
    return item
  }

  update(userId, id, patch = {}) {
    const data = this._read(userId)
    const item = data.items.find((row) => row.id === id)
    if (!item) return null
    if (patch.prompt !== undefined) item.prompt = String(patch.prompt)
    if (patch.summary !== undefined) item.summary = String(patch.summary || '').trim().slice(0, 80)
    if (patch.enabled !== undefined) item.enabled = !!patch.enabled
    if (patch.schedule !== undefined) {
      item.schedule = normalizeSchedule(patch.schedule)
      item.nextRunAt = computeNextRun(item.schedule, new Date(), this.timezone)
    }
    this._write(userId, data)
    return item
  }

  remove(userId, id) {
    const data = this._read(userId)
    const before = data.items.length
    data.items = data.items.filter((item) => item.id !== id)
    if (data.items.length === before) return false
    this._write(userId, data)
    return true
  }

  /**
   * 到点该跑的任务。
   *   - idle：最近用户消息时间 lastActivity 距今 >= idleHours，且不在安静时段、且过了 nextRunAt（再次触发间隔）
   *   - at：到点即到期；过期超过 2 小时不补发并清理
   *   - 其余：nextRunAt <= now
   */
  due(userId, now = new Date(), { lastActivity = null } = {}) {
    const nowMs = now.getTime()
    const data = this._read(userId)
    const due = []
    const expired = []
    for (const item of data.items) {
      if (!item.enabled || !item.schedule) continue
      const s = item.schedule
      if (s.type === 'idle') {
        if (this._idleDue(s, { now: nowMs, lastActivity, nextRunAt: item.nextRunAt })) due.push(item)
        continue
      }
      if (s.type === 'at') {
        const at = Number(s.at)
        if (!Number.isFinite(at) || nowMs < at) continue
        if (nowMs - at > AT_EXPIRE_MS) expired.push(item.id)
        else due.push(item)
        continue
      }
      if (item.nextRunAt && new Date(item.nextRunAt).getTime() <= nowMs) due.push(item)
    }
    if (expired.length) {
      data.items = data.items.filter((item) => !expired.includes(item.id))
      this._write(userId, data)
    }
    return due
  }

  _idleDue(schedule, { now, lastActivity, nextRunAt }) {
    if (!schedule.idleHours || !lastActivity) return false
    if (now - lastActivity < Number(schedule.idleHours) * HOUR_MS) return false
    if (schedule.quietHours && inQuietHours(schedule.quietHours, new Date(now))) return false
    if (nextRunAt && now < new Date(nextRunAt).getTime()) return false
    return true
  }

  markRun(userId, id, result = null, at = new Date()) {
    const data = this._read(userId)
    const item = data.items.find((row) => row.id === id)
    if (!item) return null
    item.lastRunAt = at.toISOString()
    item.lastResult = result
    const s = item.schedule || {}
    if (s.type === 'at') {
      // 一次性：运行中/跑完都不再到期，跑完后由调度器删除任务
      item.nextRunAt = null
    } else if (s.type === 'idle') {
      const hours = Number(s.refireHours) || Number(s.idleHours) || 1
      item.nextRunAt = new Date(at.getTime() + hours * HOUR_MS).toISOString()
    } else {
      item.nextRunAt = computeNextRun(s, at, this.timezone)
    }
    this._write(userId, data)
    return item
  }
}

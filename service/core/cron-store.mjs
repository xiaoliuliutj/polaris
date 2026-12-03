/**
 * 定时任务存储
 *
 * schedule:
 *   { type:'daily', hour, minute }
 *   { type:'weekly', dayOfWeek, hour, minute }
 *   { type:'every', minutes }
 */
import path from 'node:path'
import { userDir, ensureUserDirs } from './paths.mjs'
import { readJson, writeJson } from './json-store.mjs'
import { newId } from '../../packages/shared/ids.mjs'

function nowIso() {
  return new Date().toISOString()
}

export function computeNextRun(schedule, from = new Date()) {
  const base = new Date(from)
  if (schedule.type === 'every') {
    const minutes = Math.max(1, Number(schedule.minutes) || 60)
    return new Date(base.getTime() + minutes * 60000).toISOString()
  }
  const hour = Math.max(0, Math.min(23, Number(schedule.hour) || 0))
  const minute = Math.max(0, Math.min(59, Number(schedule.minute) || 0))
  const next = new Date(base)
  next.setSeconds(0, 0)
  next.setHours(hour, minute, 0, 0)
  if (schedule.type === 'weekly') {
    const target = Math.max(0, Math.min(6, Number(schedule.dayOfWeek) || 0))
    let delta = (target - next.getDay() + 7) % 7
    if (delta === 0 && next.getTime() <= base.getTime()) delta = 7
    next.setDate(next.getDate() + delta)
    return next.toISOString()
  }
  // daily
  if (next.getTime() <= base.getTime()) next.setDate(next.getDate() + 1)
  return next.toISOString()
}

export class CronStore {
  constructor(dataDir) {
    this.dataDir = dataDir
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

  create(userId, { id = null, prompt, schedule, enabled = true } = {}) {
    const text = String(prompt || '').trim()
    if (!text) throw new Error('定时任务 prompt 不能为空')
    if (!schedule || !['daily', 'weekly', 'every'].includes(schedule.type)) {
      throw new Error('schedule.type 必须是 daily | weekly | every')
    }
    const item = {
      id: id || newId('cron'),
      prompt: text,
      enabled: !!enabled,
      schedule: { ...schedule },
      nextRunAt: computeNextRun(schedule),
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
    if (patch.enabled !== undefined) item.enabled = !!patch.enabled
    if (patch.schedule !== undefined) {
      item.schedule = { ...patch.schedule }
      item.nextRunAt = computeNextRun(item.schedule)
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

  due(userId, now = new Date()) {
    return this._read(userId).items.filter((item) => (
      item.enabled && item.nextRunAt && new Date(item.nextRunAt).getTime() <= now.getTime()
    ))
  }

  markRun(userId, id, result = null, at = new Date()) {
    const data = this._read(userId)
    const item = data.items.find((row) => row.id === id)
    if (!item) return null
    item.lastRunAt = at.toISOString()
    item.lastResult = result
    item.nextRunAt = computeNextRun(item.schedule, at)
    this._write(userId, data)
    return item
  }
}

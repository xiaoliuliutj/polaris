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
import { cronNextRun } from './tz.mjs'

function nowIso() {
  return new Date().toISOString()
}

/** 下一次触发时刻：按配置时区（IANA 名称）解释 hour/minute/dayOfWeek，默认 Asia/Shanghai */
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
    if (!schedule || !['daily', 'weekly', 'every'].includes(schedule.type)) {
      throw new Error('schedule.type 必须是 daily | weekly | every')
    }
    const item = {
      id: id || newId('cron'),
      prompt: text,
      summary: String(summary || '').trim().slice(0, 80),
      enabled: !!enabled,
      schedule: { ...schedule },
      nextRunAt: computeNextRun(schedule, new Date(), this.timezone),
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
      item.schedule = { ...patch.schedule }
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
    item.nextRunAt = computeNextRun(item.schedule, at, this.timezone)
    this._write(userId, data)
    return item
  }
}

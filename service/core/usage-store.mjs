/**
 * 用量记账（只记录，不限额、不账单）
 *
 * data/users/<uid>/app/usage/<YYYY-MM>.jsonl
 * 记录：ts / runId / messageId / model / input / output / cacheRead / cacheWrite
 */
import fs from 'node:fs'
import path from 'node:path'
import { usageDir, ensureUserDirs } from './paths.mjs'
import { appendJsonl, readJsonl, ensureDir } from './json-store.mjs'

function monthKey(date = new Date()) {
  const d = new Date(date)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

export class UsageStore {
  constructor(dataDir) {
    this.dataDir = dataDir
  }

  _file(userId, month) {
    ensureUserDirs(this.dataDir, userId)
    const dir = usageDir(this.dataDir, userId)
    ensureDir(dir)
    return path.join(dir, `${month}.jsonl`)
  }

  record(userId, { runId, messageId, model, usage, ts = new Date() }) {
    if (!usage) return null
    const entry = {
      ts: new Date(ts).toISOString(),
      runId: runId || null,
      messageId: messageId || null,
      model: model || 'unknown',
      input: Number(usage.input) || 0,
      output: Number(usage.output) || 0,
      cacheRead: Number(usage.cacheRead) || 0,
      cacheWrite: Number(usage.cacheWrite) || 0,
    }
    appendJsonl(this._file(userId, monthKey(ts)), entry)
    return entry
  }

  list(userId, { month = monthKey(), limit = 1000 } = {}) {
    return readJsonl(this._file(userId, month)).slice(-limit)
  }

  summary(userId, { month = monthKey() } = {}) {
    const rows = this.list(userId, { month, limit: 1e9 })
    const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: rows.length }
    for (const row of rows) {
      total.input += row.input || 0
      total.output += row.output || 0
      total.cacheRead += row.cacheRead || 0
      total.cacheWrite += row.cacheWrite || 0
    }
    return { month, total, records: rows.slice(-50) }
  }
}

export { monthKey }

/**
 * 账本存储（对齐 Jarvis 账本数据结构，供 /api/v1/ledger 账本页展示）
 *
 * 持久化：data/users/<uid>/app/ledger.json
 *   { version: 1, updatedAt, entries: [...], recentEvents: [], budget: { monthly, alertedMonth } }
 * 条目字段与 Jarvis workspace/记账/账目.json 一致（id/time/amount/direction/merchant/category/detail/channel/sources…）；
 * 月份归类按配置时区（scheduler.timezone）计算，与 Jarvis 在本机时区下的归类一致。
 * 数据来源：Jarvis 存量账目迁移（scripts/import-jarvis.mjs）。
 */
import path from 'node:path'
import { appDir, ensureUserDirs } from './paths.mjs'
import { readJson, writeJson } from './json-store.mjs'
import { zonedParts } from './tz.mjs'

function normalizeBudget(raw) {
  const monthly = Number(raw?.monthly)
  return {
    monthly: Number.isFinite(monthly) && monthly > 0 ? Math.round(monthly * 100) / 100 : 0,
    alertedMonth: String(raw?.alertedMonth || ''),
  }
}

export function emptyLedger() {
  return { version: 1, updatedAt: '', entries: [], recentEvents: [], budget: { monthly: 0, alertedMonth: '' }, lastBriefMonth: '' }
}

export class LedgerStore {
  constructor(dataDir, { timezone = 'Asia/Shanghai' } = {}) {
    this.dataDir = dataDir
    this.timezone = timezone
  }

  _file(userId) {
    return path.join(appDir(this.dataDir, userId), 'ledger.json')
  }

  /** 账目所属月份（YYYY-MM，按配置时区） */
  monthKey(value = new Date()) {
    const date = value instanceof Date ? value : new Date(value)
    if (Number.isNaN(date.getTime())) return ''
    const p = zonedParts(date, this.timezone)
    return `${p.year}-${String(p.month).padStart(2, '0')}`
  }

  read(userId) {
    const raw = readJson(this._file(userId), null)
    if (!raw || !Array.isArray(raw.entries)) return emptyLedger()
    return {
      version: 1,
      updatedAt: raw.updatedAt || '',
      entries: raw.entries,
      recentEvents: Array.isArray(raw.recentEvents) ? raw.recentEvents : [],
      budget: normalizeBudget(raw.budget),
      lastBriefMonth: String(raw.lastBriefMonth || ''),
    }
  }

  write(userId, ledger) {
    ensureUserDirs(this.dataDir, userId)
    ledger.updatedAt = new Date().toISOString()
    ledger.entries.sort((a, b) => Date.parse(a.time) - Date.parse(b.time))
    writeJson(this._file(userId), ledger)
    return ledger
  }

  summarize(entries, { month = '' } = {}) {
    const list = (entries || []).filter((e) => {
      if (!month) return true
      return this.monthKey(e.time) === month
    })
    let expense = 0
    let income = 0
    const byCategory = {}
    for (const e of list) {
      const amount = Number(e.amount) || 0
      if (e.direction === 'income') { income += amount; continue }
      expense += amount
      const key = e.category || '其他'
      if (!byCategory[key]) byCategory[key] = { total: 0, count: 0, details: {} }
      byCategory[key].total += amount
      byCategory[key].count += 1
      const detailKey = e.detail || ''
      if (detailKey) byCategory[key].details[detailKey] = (byCategory[key].details[detailKey] || 0) + amount
    }
    return {
      count: list.length,
      expense: Math.round(expense * 100) / 100,
      income: Math.round(income * 100) / 100,
      byCategory,
    }
  }

  budgetStatus(ledger, month = this.monthKey(new Date())) {
    const monthly = Number(ledger?.budget?.monthly) || 0
    const spent = this.summarize(ledger?.entries, { month }).expense
    return {
      month,
      monthly,
      spent,
      remaining: monthly > 0 ? Math.round((monthly - spent) * 100) / 100 : 0,
      exceeded: monthly > 0 && spent > monthly,
      percent: monthly > 0 ? Math.min(999, Math.round((spent / monthly) * 100)) : 0,
    }
  }

  /** v1 账本页数据：GET /api/v1/ledger?month=YYYY-MM */
  view(userId, monthRaw = '', now = new Date()) {
    const nowMonth = this.monthKey(now)
    const asked = String(monthRaw || '')
    const month = /^\d{4}-\d{2}$/.test(asked) ? asked : nowMonth
    const ledger = this.read(userId)
    const summary = this.summarize(ledger.entries, { month })
    const entries = ledger.entries
      .filter((e) => this.monthKey(e.time) === month)
      .slice()
      .sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
    const budget = this.budgetStatus(ledger, month)
    const months = [...new Set(ledger.entries.map((e) => this.monthKey(e.time)).filter(Boolean))].sort().reverse()
    return { month, months, summary, entries, budget }
  }
}

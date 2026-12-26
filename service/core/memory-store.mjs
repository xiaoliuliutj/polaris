/**
 * 长期记忆（JSONL）
 *
 * 类型：preference / session_summary / fact / project_file / schedule
 * 提取：文本里的 [MEMORY:type:content] 标记
 * 渲染顺序：偏好 → 会话摘要 → 事实 → 项目文件 → 日程
 */
import fs from 'node:fs'
import path from 'node:path'
import { memoryFile, ensureUserDirs } from './paths.mjs'
import { readJsonl, appendJsonl, writeJson, ensureDir } from './json-store.mjs'
import { newId } from '../../packages/shared/ids.mjs'

const TYPE_ORDER = ['preference', 'session_summary', 'fact', 'project_file', 'schedule']
const TAG_RE = /\[MEMORY:(preference|session_summary|fact|project_file|schedule):([\s\S]*?)\]/g

function nowIso() {
  return new Date().toISOString()
}

export class MemoryStore {
  constructor(dataDir) {
    this.dataDir = dataDir
  }

  _file(userId) {
    ensureUserDirs(this.dataDir, userId)
    return memoryFile(this.dataDir, userId)
  }

  list(userId) {
    return readJsonl(this._file(userId))
  }

  add(userId, { type = 'fact', content, source = null, refs = [], data = undefined } = {}) {
    const text = String(content || '').trim()
    if (!text) return null
    const allowed = TYPE_ORDER.includes(type) ? type : 'fact'
    const existing = this.list(userId).find((m) => m.type === allowed && m.content === text)
    if (existing) {
      existing.lastMentioned = nowIso()
      existing.mentions = (existing.mentions || 1) + 1
      if (data !== undefined) existing.data = data
      this._rewrite(userId, this.list(userId).map((m) => (m.id === existing.id ? existing : m)))
      return existing
    }
    const entry = {
      id: newId('mem'),
      type: allowed,
      content: text,
      source,
      refs,
      ...(data !== undefined ? { data } : {}),
      mentions: 1,
      lastMentioned: nowIso(),
      createdAt: nowIso(),
    }
    appendJsonl(this._file(userId), entry)
    return entry
  }

  /** 用新条目替换满足条件的记忆（保留其他条目顺序）；日程归档用 */
  replaceWhere(userId, predicate, nextEntries = []) {
    const rows = this.list(userId)
    const kept = rows.filter((m) => !predicate(m))
    const next = [...kept, ...nextEntries]
    if (JSON.stringify(next) === JSON.stringify(rows)) return false
    this._rewrite(userId, next)
    return true
  }

  remove(userId, id) {
    const rows = this.list(userId)
    const next = rows.filter((m) => m.id !== id)
    if (next.length === rows.length) return false
    this._rewrite(userId, next)
    return true
  }

  _rewrite(userId, rows) {
    const file = this._file(userId)
    ensureDir(path.dirname(file))
    const tmp = `${file}.tmp-${process.pid}`
    fs.writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8')
    fs.renameSync(tmp, file)
  }

  render(userId, { maxChars = 8000 } = {}) {
    const rows = this.list(userId)
    const grouped = new Map()
    for (const row of rows) {
      const list = grouped.get(row.type) || []
      list.push(row)
      grouped.set(row.type, list)
    }
    const lines = []
    let used = 0
    for (const type of TYPE_ORDER) {
      const list = grouped.get(type) || []
      if (!list.length) continue
      const label = {
        preference: '用户偏好',
        session_summary: '会话摘要',
        fact: '事实',
        project_file: '项目文件',
        schedule: '日程',
      }[type]
      lines.push(`## ${label}`)
      for (const row of list) {
        const line = `- ${row.content}`
        if (used + line.length > maxChars) break
        lines.push(line)
        used += line.length
      }
    }
    return lines.join('\n')
  }

  /** 从文本提取记忆标签，返回去掉标签后的文本与条目 */
  extractTags(text) {
    const entries = []
    const cleaned = String(text || '').replace(TAG_RE, (_, type, content) => {
      const value = content.trim()
      if (value) entries.push({ type, content: value })
      return ''
    }).replace(/\n{3,}/g, '\n\n').trim()
    return { text: cleaned, entries }
  }

  ingestTags(userId, text, source = null) {
    const { text: cleaned, entries } = this.extractTags(text)
    for (const entry of entries) this.add(userId, { ...entry, source })
    return { text: cleaned, entries }
  }
}

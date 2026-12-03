/**
 * 文件存储基础工具：原子 JSON 写入 + JSONL 追加/读取。
 * 不引入数据库；所有状态可读、可复制、可迁移。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJson(file, value) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
  return value
}

export function appendJsonl(file, value) {
  ensureDir(path.dirname(file))
  fs.appendFileSync(file, JSON.stringify(value) + '\n', 'utf8')
  return value
}

export function readJsonl(file, { limit = 0, fromEnd = false } = {}) {
  if (!fs.existsSync(file)) return []
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const rows = []
  const start = fromEnd ? Math.max(0, lines.length - limit) : 0
  const end = fromEnd ? lines.length : (limit > 0 ? limit : lines.length)
  for (let i = start; i < end; i++) {
    const line = lines[i].trim()
    if (!line) continue
    try { rows.push(JSON.parse(line)) } catch {}
  }
  return rows
}

export function countJsonl(file) {
  if (!fs.existsSync(file)) return 0
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length
}

export function fileSize(file) {
  try { return fs.statSync(file).size } catch { return 0 }
}

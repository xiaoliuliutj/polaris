/**
 * Jarvis 存量数据迁移（会话/记忆/人设/日程/定时任务/文件/设置/用量）
 *
 * 用法：
 *   node scripts/import-jarvis.mjs --src <Jarvis用户目录> --data <Polaris data目录> --user <uid> [--dry-run] [--force]
 *
 * 不迁移：凭证/模型 Key（避免密钥进入新库）、微信渠道状态、临时日志。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeNextRun } from '../service/core/cron-store.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const opt = (name, fallback = null) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : fallback
}
const flag = (name) => args.includes(name)

const SRC = path.resolve(opt('--src', 'E:/Jarvis/userdata/user_1efb13a1ec'))
const DATA = path.resolve(opt('--data', path.join(ROOT, 'data')))
const USER_ID = opt('--user', 'owner')
const DRY = flag('--dry-run')
const FORCE = flag('--force')

const target = path.join(DATA, 'users', USER_ID)
const report = []
function say(line) { console.log(line); report.push(line) }

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
function readJsonl(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line) } catch { return null }
  }).filter(Boolean)
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}
function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''), 'utf8')
}
function copyFile(from, to) {
  if (!fs.existsSync(from)) return false
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.copyFileSync(from, to)
  return true
}

function mapMessage(row, index) {
  const type = ['user', 'assistant', 'tool', 'file', 'system'].includes(row.type) ? row.type : 'system'
  let text = String(row.text || '')
  if (!text && row.name) text = `[${row.name}] ${JSON.stringify(row.input || {})}`
  return {
    id: row.id || `mig_${String(index + 1).padStart(6, '0')}`,
    messageId: null,
    seq: index + 1,
    type,
    role: type,
    text,
    attachments: [],
    sourceDevice: null,
    toolCallId: null,
    toolName: row.name || null,
    meta: row.name ? { migratedFromJarvis: true, input: row.input || null } : { migratedFromJarvis: true },
    timestamp: row.timestamp || new Date().toISOString(),
  }
}

function migrateSessions() {
  const sessionsDir = path.join(SRC, 'sessions')
  const index = readJson(path.join(sessionsDir, 'index.json'), [])
  const list = Array.isArray(index) ? index : (index.sessions || [])
  if (!list.length) {
    say('- 会话：未找到 index.json 或为空，跳过')
    return
  }
  const current = list.find((s) => s.isCurrent) || list[0]
  const messageFile = path.join(sessionsDir, `${current.sessionId}.messages.jsonl`)
  const rows = readJsonl(messageFile)
  const messages = rows.map(mapMessage)
  say(`- 会话：${current.name || current.sessionId}，消息 ${messages.length} 条`)
  if (DRY) return

  writeJsonl(path.join(target, 'sessions', 'default.messages.jsonl'), messages)
  const now = current.lastActiveAt || new Date().toISOString()
  writeJson(path.join(target, 'sessions', 'default.json'), {
    id: 'default',
    name: current.name || '默认会话',
    agentSessionId: current.agentSessionId || `agent_migrated_${Date.now()}`,
    seq: messages.length,
    createdAt: current.createdAt || now,
    lastActiveAt: now,
    digest: null,
  })
  writeJson(path.join(target, 'sessions', 'index.json'), {
    version: 1,
    sessions: [{ id: 'default', name: current.name || '默认会话', createdAt: current.createdAt || now, lastActiveAt: now }],
  })
}

function migrateMemory() {
  const source = path.join(SRC, 'memory', 'long-term.jsonl')
  const rows = readJsonl(source).filter((row) => row && row.content)
  say(`- 长期记忆：${rows.length} 条`)
  if (!DRY && rows.length) writeJsonl(path.join(target, 'memory', 'long-term.jsonl'), rows)
}

function migratePersona() {
  const source = path.join(SRC, 'persona.md')
  if (!fs.existsSync(source)) {
    say('- 人设：未找到，跳过')
    return
  }
  const text = fs.readFileSync(source, 'utf8')
  say(`- 人设：${text.length} 字`)
  if (!DRY) copyFile(source, path.join(target, 'persona.md'))
}

function migrateSchedules() {
  const source = path.join(SRC, 'schedules.json')
  const rows = readJson(source, [])
  if (!Array.isArray(rows) || !rows.length) {
    say('- 日程：无')
    return
  }
  const items = rows.map((row) => ({
    id: row.id || `sch_mig_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
    title: row.title || '未命名日程',
    startAt: row.startAt,
    remindBeforeMinutes: Number(row.remindBeforeMinutes) || 0,
    remindAt: new Date(new Date(row.startAt).getTime() - (Number(row.remindBeforeMinutes) || 0) * 60000).toISOString(),
    status: row.status === 'done' ? 'done' : row.status === 'cancelled' ? 'cancelled' : 'pending',
    priority: row.priority || 'normal',
    notes: row.notes || '',
    outcome: row.outcome || '',
    remindedAt: row.reminderSentAt || null,
    createdAt: row.createdAt || new Date().toISOString(),
  }))
  say(`- 日程：${items.length} 条（${items.filter((i) => i.status === 'done').length} 已完成）`)
  if (!DRY) writeJson(path.join(target, 'schedules.json'), { version: 1, items })
}

function migrateCrons() {
  const source = path.join(SRC, 'crons.json')
  const rows = readJson(source, [])
  if (!Array.isArray(rows) || !rows.length) {
    say('- 定时任务：无')
    return
  }
  const items = rows.map((row) => {
    const schedule = row.schedule?.type
      ? row.schedule
      : { type: 'daily', hour: Number(row.schedule?.hour) || 0, minute: Number(row.schedule?.minute) || 0 }
    return {
      id: row.id || `cron_mig_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      prompt: String(row.prompt || ''),
      enabled: !!row.enabled,
      schedule,
      nextRunAt: computeNextRun(schedule),
      lastRunAt: null,
      lastResult: null,
      createdAt: row.createdAt || new Date().toISOString(),
    }
  })
  say(`- 定时任务：${items.length} 条（${items.filter((i) => i.enabled).length} 启用）`)
  if (!DRY) writeJson(path.join(target, 'cron.json'), { version: 1, items })
}

function migrateFiles() {
  const source = path.join(SRC, 'files')
  if (!fs.existsSync(source)) {
    say('- 文件：无')
    return
  }
  let count = 0
  for (const box of ['inbox', 'outbox', 'screenshots']) {
    const dir = path.join(source, box)
    if (!fs.existsSync(dir)) continue
    for (const name of fs.readdirSync(dir)) {
      const from = path.join(dir, name)
      if (!fs.statSync(from).isFile()) continue
      count += 1
      if (!DRY) copyFile(from, path.join(target, 'files', box, name))
    }
  }
  say(`- 文件：${count} 个（复制文件本体，索引需后续重建）`)
}

function migrateApp() {
  const source = path.join(SRC, 'app')
  if (!fs.existsSync(source)) {
    say('- App 数据：无')
    return
  }
  const picked = []
  for (const name of ['settings.json', 'pricing.json']) {
    const from = path.join(source, name)
    if (!fs.existsSync(from)) continue
    picked.push(name)
    if (!DRY) copyFile(from, path.join(target, 'app', name))
  }
  say(`- App 数据：${picked.length ? picked.join(', ') : '无'}（跳过 models.json 与密钥）`)
}

function migrateLedger() {
  const source = path.join(SRC, 'workspace', '记账', '账目.json')
  const raw = readJson(source, null)
  if (!raw || !Array.isArray(raw.entries)) {
    say('- 账本：未找到 workspace/记账/账目.json，跳过')
    return
  }
  const ledger = {
    version: 1,
    updatedAt: raw.updatedAt || new Date().toISOString(),
    entries: raw.entries,
    recentEvents: Array.isArray(raw.recentEvents) ? raw.recentEvents : [],
    budget: raw.budget && typeof raw.budget === 'object'
      ? raw.budget
      : { monthly: 0, alertedMonth: '' },
  }
  const monthly = Number(ledger.budget?.monthly) || 0
  say(`- 账本：${ledger.entries.length} 笔（月预算 ${monthly} 元）`)
  if (!DRY) writeJson(path.join(target, 'app', 'ledger.json'), ledger)
}

function backupTarget() {
  if (!fs.existsSync(target)) return null
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dest = path.join(DATA, 'backups', `import-jarvis-${stamp}`)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.cpSync(target, dest, { recursive: true })
  return dest
}

try {
  if (!fs.existsSync(SRC)) throw new Error(`源目录不存在：${SRC}`)
  say(`Polaris 迁移${DRY ? '（dry-run）' : ''}`)
  say(`源：${SRC}`)
  say(`目标：${target}`)

  if (!DRY) {
    const marker = path.join(target, 'sessions', 'default.messages.jsonl')
    if (fs.existsSync(marker) && !FORCE) {
      throw new Error('目标已有会话数据；确认覆盖请加 --force')
    }
    const backup = backupTarget()
    if (backup) say(`- 已备份目标到 ${backup}`)
  }

  migrateSessions()
  migrateMemory()
  migratePersona()
  migrateSchedules()
  migrateCrons()
  migrateFiles()
  migrateApp()
  migrateLedger()

  say('迁移完成。下一步：启动 Polaris，检查历史与日程。')
  if (!DRY) {
    fs.writeFileSync(path.join(DATA, `import-jarvis-${Date.now()}.log`), report.join('\n') + '\n', 'utf8')
  }
} catch (err) {
  console.error('迁移失败：', err.message)
  process.exit(1)
}

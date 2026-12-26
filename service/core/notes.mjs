/**
 * 每用户笔记（data/users/<uid>/notes/）
 *   tasks.md      待办（- [ ] / - [x]）
 *   schedule.md   纯文本日程记录（不会提醒；需要提醒用 schedule.*）
 *   <tag>.md      笔记/资料（按标签分文件）
 */
import fs from 'node:fs'
import path from 'node:path'
import { notesDir } from './paths.mjs'

function safeTag(tag) {
  return String(tag || 'general').replace(/[^a-zA-Z0-9_一-龥-]/g, '_') || 'general'
}

function files(dataDir, userId) {
  const dir = notesDir(dataDir, userId)
  return {
    dir,
    tasks: path.join(dir, 'tasks.md'),
    schedule: path.join(dir, 'schedule.md'),
  }
}

function ensureFile(file, header) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (!fs.existsSync(file)) fs.writeFileSync(file, header + '\n', 'utf8')
}

function readFile(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
}

function nowText() {
  return new Date().toLocaleString('zh-CN', { hour12: false })
}

export function notesAdd(dataDir, userId, { type = 'note', title, content = '', tag = '', due = '' } = {}) {
  const f = files(dataDir, userId)
  const t = String(title || '').trim()
  if (!t) throw new Error('title 必填')
  const body = content ? `\n  ${String(content).replace(/\n/g, '\n  ')}` : ''
  const dateStr = new Date().toISOString().slice(0, 10)

  if (type === 'task') {
    ensureFile(f.tasks, '# 待办事项')
    const dueStr = due ? ` (due: ${due})` : ''
    fs.appendFileSync(f.tasks, `\n- [ ] **${t}**${dueStr} _(${dateStr})_${body}\n`, 'utf8')
    return `✅ 已添加任务：${t}`
  }
  if (type === 'schedule') {
    ensureFile(f.schedule, '# 日程安排')
    fs.appendFileSync(f.schedule, `\n- **${due || dateStr}** ${t}${body}\n`, 'utf8')
    return `✅ 已添加日程：${t}`
  }
  if (type === 'note') {
    const fileTag = safeTag(tag)
    const noteFile = path.join(f.dir, `${fileTag}.md`)
    ensureFile(noteFile, `# 笔记：${tag || '通用'}`)
    fs.appendFileSync(noteFile, `\n## ${t} _(${nowText()})_${content ? `\n${content}\n` : ''}\n`, 'utf8')
    return `✅ 已添加笔记 [${fileTag}]：${t}`
  }
  throw new Error(`未知记录类型：${type}`)
}

export function notesRead(dataDir, userId, { type = 'note', tag = '' } = {}) {
  const f = files(dataDir, userId)
  if (type === 'task') return readFile(f.tasks) || '（暂无待办）'
  if (type === 'schedule') return readFile(f.schedule) || '（暂无日程）'
  if (type === 'note') {
    if (!tag) {
      const list = fs.existsSync(f.dir)
        ? fs.readdirSync(f.dir).filter((name) => name.endsWith('.md') && name !== 'tasks.md' && name !== 'schedule.md')
        : []
      return list.length ? list.join('\n') : '（暂无笔记）'
    }
    const fileTag = safeTag(tag)
    return readFile(path.join(f.dir, `${fileTag}.md`)) || `（暂无 [${tag}] 笔记）`
  }
  throw new Error(`未知记录类型：${type}`)
}

export function notesTaskDone(dataDir, userId, { keyword } = {}) {
  const f = files(dataDir, userId)
  const kw = String(keyword || '').trim()
  if (!kw) throw new Error('keyword 必填')
  if (!fs.existsSync(f.tasks)) return '暂无待办文件'
  const lines = fs.readFileSync(f.tasks, 'utf8').split('\n')
  let count = 0
  const updated = lines.map((line) => {
    if (line.startsWith('- [ ]') && line.includes(kw)) {
      count++
      return line.replace('- [ ]', '- [x]')
    }
    return line
  })
  if (!count) return `未找到包含 "${kw}" 的待办`
  fs.writeFileSync(f.tasks, updated.join('\n'), 'utf8')
  return `✅ 已标记 ${count} 条任务为完成`
}

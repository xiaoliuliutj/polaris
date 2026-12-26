/**
 * 定时任务历史留档
 *
 *   data/users/<uid>/cron-history.md    每次运行一段可读记录（时间｜任务｜状态｜正文）
 *   data/users/<uid>/cron-archive.jsonl 每次运行一条完整请求/响应（供 v1 cron archive 接口读取）
 */
import fs from 'node:fs'
import { cronHistoryFile, cronArchiveFile, ensureUserDirs } from './paths.mjs'

function formatWhen(at) {
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return String(at || '')
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

/** 追加一次定时任务运行记录（Markdown 摘要 + JSONL 完整归档） */
export function appendCronRun(dataDir, userId, {
  at = new Date().toISOString(),
  taskId = '',
  task = '定时任务',
  summary = '',
  request = '',
  response = '',
  silent = false,
  isError = false,
  tools = [],
  runId = null,
} = {}) {
  ensureUserDirs(dataDir, userId)
  const body = String(response || '').trim() || (silent ? '（静默，无提醒）' : '（无输出）')
  const toolLine = Array.isArray(tools) && tools.length ? `\n- 工具：${tools.filter(Boolean).join(', ')}` : ''
  const section = `\n## ${formatWhen(at)}｜${String(task || '定时任务').slice(0, 60)}\n- 状态：${isError ? '失败' : '成功'}${toolLine}\n\n${body}\n`
  fs.appendFileSync(cronHistoryFile(dataDir, userId), section, 'utf-8')
  const entry = {
    at,
    taskId: String(taskId || ''),
    task: String(task || ''),
    summary: String(summary || ''),
    request: String(request || ''),
    response: String(response || ''),
    silent: !!silent,
    isError: !!isError,
    tools: Array.isArray(tools) ? tools : [],
    runId: runId || null,
  }
  fs.appendFileSync(cronArchiveFile(dataDir, userId), JSON.stringify(entry) + '\n', 'utf-8')
  return entry
}

/** 读最近 N 条归档（可按 taskId 过滤），按时间倒序 */
export function readCronArchive(dataDir, userId, { taskId = '', limit = 20 } = {}) {
  const file = cronArchiveFile(dataDir, userId)
  if (!fs.existsSync(file)) return []
  let lines
  try {
    lines = fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean)
  } catch {
    return []
  }
  const out = []
  const max = Math.max(1, Math.min(200, Number(limit) || 20))
  for (let i = lines.length - 1; i >= 0 && out.length < max; i -= 1) {
    try {
      const item = JSON.parse(lines[i])
      if (taskId && item.taskId !== taskId) continue
      out.push(item)
    } catch {}
  }
  return out
}

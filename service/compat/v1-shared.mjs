/**
 * Jarvis App v1 协议适配：共享映射（HTTP 与 WS 共用，纯函数，不碰存储）
 *
 * 背景：/app/ 前端拷自 Jarvis App（app/web），它说 Jarvis 的 /api/v1/* 与 /ws 协议。
 * 这里把 Polaris 内部数据结构转成 v1 前端读取的形状。
 */

export function isoNow() {
  return new Date().toISOString()
}

export function shortText(value, max = 40) {
  const text = String(value || '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

export function kindOfMime(mime) {
  const m = String(mime || '').toLowerCase()
  if (m.startsWith('image/')) return 'image'
  if (m.startsWith('video/')) return 'video'
  if (m.startsWith('audio/')) return 'audio'
  return 'file'
}

/**
 * Polaris 会话消息 → v1 消息
 *   user → role:'user'；assistant → role:'bot'；system → role:'system'
 *   tool 消息是给模型看的工具结果，前端不展示，返回 null
 *   runSource === 'cron' 的助手消息带 tag:'cron'（前端的「⏰ 定时任务」标签）
 */
export function mapSessionMessage(msg, { runSource = null } = {}) {
  if (!msg) return null
  if (msg.type === 'tool' || msg.role === 'tool') return null
  const base = {
    id: msg.id,
    seq: msg.seq,
    ts: msg.timestamp || msg.ts || isoNow(),
    text: String(msg.text ?? ''),
  }
  if (msg.type === 'user') {
    const out = { ...base, role: 'user' }
    const attachments = Array.isArray(msg.attachments) ? msg.attachments : []
    if (attachments.length) {
      out.attachments = attachments.map((item) => {
        const id = item.id || item.fileId || ''
        return {
          id,
          mediaId: item.mediaId || item.fileId || id,
          fileName: item.fileName || item.name || '附件',
          mime: item.mime || '',
          size: Number(item.size) || 0,
          kind: item.kind || kindOfMime(item.mime),
        }
      })
    }
    return out
  }
  if (msg.type === 'assistant') {
    const out = { ...base, role: 'bot' }
    if (runSource === 'cron') out.tag = 'cron'
    return out
  }
  if (msg.type === 'system') return { ...base, role: 'system' }
  return { ...base, role: 'bot' }
}

/** Polaris 审批记录 → v1 审批（前端读取 id / summary / command / expiresAt） */
export function mapApproval(rec) {
  if (!rec) return null
  let command = String(rec.tool || '')
  if (rec.args && typeof rec.args === 'object' && Object.keys(rec.args).length) {
    try { command += ` ${JSON.stringify(rec.args)}` } catch {}
  }
  return {
    id: rec.approvalId,
    summary: rec.reason || `工具 ${rec.tool} 需要审批`,
    command: command.length > 500 ? `${command.slice(0, 500)}…` : command,
    expiresAt: rec.expiresAt || null,
    createdAt: rec.createdAt || null,
    status: rec.status || 'pending',
    tool: rec.tool || '',
    runId: rec.runId || null,
  }
}

/** Polaris 日程 → v1 日程（字段按前端渲染需要补齐） */
export function mapSchedule(item) {
  return {
    id: item.id,
    title: item.title || '',
    startAt: item.startAt,
    remindBeforeMinutes: Number(item.remindBeforeMinutes) || 0,
    notes: item.notes || '',
    priority: item.priority || 'normal',
    status: item.status || 'pending',
    outcome: item.outcome || '',
    reminderSentAt: item.remindedAt || null,
    createdAt: item.createdAt || null,
  }
}

/** Polaris cron 的 schedule（daily/weekly/every）→ 前端编辑弹窗读取的 v1 规则 */
export function v1ScheduleOfCron(schedule) {
  const s = schedule || {}
  if (s.type === 'weekly') {
    return { dayOfWeek: Number(s.dayOfWeek) || 0, hour: Number(s.hour) || 0, minute: Number(s.minute) || 0 }
  }
  if (s.type === 'daily') return { hour: Number(s.hour) || 0, minute: Number(s.minute) || 0 }
  if (s.type === 'every') return { minute: 0, everyMinutes: Number(s.minutes) || 60 }
  return {}
}

export function cronScheduleText(schedule) {
  const s = schedule || {}
  const hm = `${String(Number(s.hour) || 0).padStart(2, '0')}:${String(Number(s.minute) || 0).padStart(2, '0')}`
  if (s.type === 'weekly') {
    const names = ['每周日', '每周一', '每周二', '每周三', '每周四', '每周五', '每周六']
    const dow = Math.max(0, Math.min(6, Number(s.dayOfWeek) || 0))
    return `${names[dow]} ${hm}`
  }
  if (s.type === 'every') return `每 ${Math.max(1, Number(s.minutes) || 60)} 分钟`
  return `每天 ${hm}`
}

/**
 * v1（前端弹窗）的定时规则 → Polaris cron schedule（daily/weekly/every）
 * 不支持的规则直接抛错，message 可原样给前端展示。
 */
export function polarisCronSchedule(v1) {
  const s = v1 || {}
  if (s.at !== undefined) throw new Error('北极星定时任务暂不支持「一次性」规则')
  if (s.idleHours !== undefined) throw new Error('北极星定时任务暂不支持「空闲触发」规则')
  if (s.dayOfMonth !== undefined) throw new Error('北极星定时任务暂不支持「每月」规则')
  if (s.dailyRandom !== undefined) throw new Error('北极星定时任务暂不支持「随机」规则')
  const hour = Number(s.hour)
  const minute = Number(s.minute)
  if (s.dayOfWeek !== undefined) {
    if (!Number.isInteger(Number(s.dayOfWeek)) || !Number.isInteger(hour) || !Number.isInteger(minute)) {
      throw new Error('定时规则不完整')
    }
    return { type: 'weekly', dayOfWeek: Number(s.dayOfWeek), hour, minute }
  }
  if (s.hour !== undefined) {
    if (!Number.isInteger(hour) || !Number.isInteger(minute)) throw new Error('定时规则不完整')
    return { type: 'daily', hour, minute }
  }
  if (s.minute !== undefined) return { type: 'every', minutes: 60 }
  throw new Error('定时规则不完整')
}

/** Polaris 定时任务 → v1 定时任务 */
export function mapCron(job) {
  const last = job.lastRunAt
    ? {
        at: job.lastRunAt,
        text: job.lastResult === 'running' ? '运行中' : String(job.lastResult || ''),
        isError: false,
        silent: false,
      }
    : null
  return {
    id: job.id,
    summary: job.summary || shortText(job.prompt, 30) || job.id,
    prompt: job.prompt || '',
    enabled: job.enabled !== false,
    schedule: v1ScheduleOfCron(job.schedule),
    scheduleText: cronScheduleText(job.schedule),
    nextRunAt: job.nextRunAt || null,
    last,
  }
}

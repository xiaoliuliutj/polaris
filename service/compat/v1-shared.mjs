/**
 * Jarvis App v1 协议适配：共享映射（HTTP 与 WS 共用，纯函数，不碰存储）
 *
 * 背景：/app/ 前端拷自 Jarvis App（app/web），它说 Jarvis 的 /api/v1/* 与 /ws 协议。
 * 这里把 Polaris 内部数据结构转成 v1 前端读取的形状。
 */
import { parseLocalDateTime, zonedParts } from '../core/tz.mjs'
import { kindOfFile } from '../core/media-type.mjs'

export { kindOfMime } from '../core/media-type.mjs'

const DEFAULT_TZ = 'Asia/Shanghai'

export function isoNow() {
  return new Date().toISOString()
}

export function shortText(value, max = 40) {
  const text = String(value || '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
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
  const mapAttachments = (items) => items.map((item) => {
    const id = item.id || item.fileId || ''
    return {
      id,
      mediaId: item.mediaId || item.fileId || id,
      fileName: item.fileName || item.name || '附件',
      mime: item.mime || '',
      size: Number(item.size) || 0,
      kind: (item.kind && item.kind !== 'file' ? item.kind : kindOfFile(item.mime, item.fileName || item.name)),
    }
  })
  if (msg.type === 'user') {
    const out = { ...base, role: 'user' }
    const attachments = Array.isArray(msg.attachments) ? msg.attachments : []
    if (attachments.length) out.attachments = mapAttachments(attachments)
    return out
  }
  if (msg.type === 'assistant') {
    const out = { ...base, role: 'bot' }
    if (runSource === 'cron') out.tag = 'cron'
    const attachments = Array.isArray(msg.attachments) ? msg.attachments : []
    if (attachments.length) out.attachments = mapAttachments(attachments)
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
    estimatedMinutes: Number(item.estimatedMinutes) || null,
    expectedDoneAt: item.expectedDoneAt || null,
    autoComplete: !!item.autoComplete,
    confirmCount: Number(item.confirmCount) || 0,
    confirmSkipCount: Number(item.confirmSkipCount) || 0,
    lastConfirmAt: item.lastConfirmAt || null,
    nextConfirmAt: item.nextConfirmAt || null,
    confirmSource: item.confirmSource || '',
    confirmStoppedAt: item.confirmStoppedAt || null,
    doneAt: item.doneAt || null,
    createdAt: item.createdAt || null,
  }
}

function hm(hour, minute) {
  const h = String(Number(hour) || 0).padStart(2, '0')
  const m = String(Number(minute) || 0).padStart(2, '0')
  return `${h}:${m}`
}

/** Polaris cron 的 schedule → 前端编辑弹窗读取的 v1 规则（与 app.js cronRuleOf 的 8 种规则对应） */
export function v1ScheduleOfCron(schedule) {
  const s = schedule || {}
  if (s.type === 'weekly') {
    return { dayOfWeek: Number(s.dayOfWeek) || 0, hour: Number(s.hour) || 0, minute: Number(s.minute) || 0 }
  }
  if (s.type === 'monthly') {
    return { dayOfMonth: Number(s.dayOfMonth) || 1, hour: Number(s.hour) || 0, minute: Number(s.minute) || 0 }
  }
  if (s.type === 'daily') return { hour: Number(s.hour) || 0, minute: Number(s.minute) || 0 }
  if (s.type === 'every') return { minute: 0, everyMinutes: Number(s.minutes) || 60 }
  if (s.type === 'hourly') return { minute: Number(s.minute) || 0 }
  if (s.type === 'at') return { at: Number(s.at) }
  if (s.type === 'dailyRandom') return { dailyRandom: s.kind === 'wake' ? 'wake' : 'sleep-start' }
  if (s.type === 'idle') {
    const out = { idleHours: Number(s.idleHours) || 1 }
    if (s.refireHours !== undefined) out.refireHours = Number(s.refireHours)
    if (s.quietHours) out.quietHours = s.quietHours
    return out
  }
  return {}
}

export function cronScheduleText(schedule, timezone = DEFAULT_TZ) {
  const s = schedule || {}
  if (s.type === 'weekly') {
    const names = ['每周日', '每周一', '每周二', '每周三', '每周四', '每周五', '每周六']
    const dow = Math.max(0, Math.min(6, Number(s.dayOfWeek) || 0))
    return `${names[dow]} ${hm(s.hour, s.minute)}`
  }
  if (s.type === 'monthly') {
    const dom = Math.max(1, Math.min(31, Number(s.dayOfMonth) || 1))
    return `每月${dom}日 ${hm(s.hour, s.minute)}`
  }
  if (s.type === 'hourly') return `每小时 :${String(Number(s.minute) || 0).padStart(2, '0')}`
  if (s.type === 'every') return `每 ${Math.max(1, Number(s.minutes) || 60)} 分钟`
  if (s.type === 'at') {
    const d = new Date(Number(s.at))
    if (Number.isNaN(d.getTime())) return '一次性'
    const p = zonedParts(d, timezone)
    const date = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
    return `一次性 ${date} ${hm(p.hour, p.minute)}`
  }
  if (s.type === 'dailyRandom') return s.kind === 'wake' ? '每天随机时刻（起床）' : '每天随机时刻（入睡）'
  if (s.type === 'idle') {
    let text = `空闲${Number(s.idleHours) || 1}小时触发`
    if (s.refireHours !== undefined) text += `，之后每${Number(s.refireHours)}小时`
    if (s.quietHours) text += `，${s.quietHours.start}:00-${s.quietHours.end}:00 安静`
    return text
  }
  return `每天 ${hm(s.hour, s.minute)}`
}

/**
 * v1（前端弹窗）的定时规则 → Polaris cron schedule
 * 覆盖 8 种规则：daily / weekly / monthly / hourly / at（一次性）/ idle（空闲）/ dailyRandom（入睡·起床）
 * 规则不合法直接抛错，message 可原样给前端展示。
 */
export function polarisCronSchedule(v1, timezone = DEFAULT_TZ) {
  const s = v1 || {}
  if (s.dailyRandom !== undefined) {
    if (s.dailyRandom !== 'wake' && s.dailyRandom !== 'sleep-start') {
      throw new Error('随机规则只支持「入睡」或「起床」')
    }
    return { type: 'dailyRandom', kind: s.dailyRandom }
  }
  if (s.at !== undefined && s.at !== null && s.at !== '') {
    const ms = typeof s.at === 'number' ? s.at : parseLocalDateTime(String(s.at), timezone).getTime()
    if (!Number.isFinite(ms)) throw new Error('一次性时间格式不对（用 YYYY-MM-DD HH:mm）')
    return { type: 'at', at: ms }
  }
  if (s.idleHours !== undefined && s.idleHours !== null && s.idleHours !== '') {
    const idleHours = Number(s.idleHours)
    if (!Number.isFinite(idleHours) || idleHours < 0.5) throw new Error('空闲小时数至少 0.5')
    const out = { type: 'idle', idleHours }
    if (s.refireHours !== undefined && s.refireHours !== null && s.refireHours !== '') {
      const refireHours = Number(s.refireHours)
      if (!Number.isFinite(refireHours) || refireHours < 1) throw new Error('再次触发间隔至少 1 小时')
      out.refireHours = refireHours
    }
    if (s.quietHours && typeof s.quietHours === 'object') out.quietHours = s.quietHours
    return out
  }
  const minuteRaw = s.minute
  const minute = Number(minuteRaw)
  if (minuteRaw === undefined || minuteRaw === '' || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new Error('分钟需为 0-59')
  }
  if (s.hour === undefined || s.hour === '') {
    if (s.dayOfWeek !== undefined || s.dayOfMonth !== undefined) throw new Error('每周/每月任务需要指定小时')
    return { type: 'hourly', minute }
  }
  const hour = Number(s.hour)
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error('小时需为 0-23')
  if (s.dayOfWeek !== undefined && s.dayOfWeek !== null && s.dayOfWeek !== '') {
    const dow = Number(s.dayOfWeek)
    if (!Number.isInteger(dow) || dow < 0 || dow > 6) throw new Error('星期需为 0-6')
    return { type: 'weekly', dayOfWeek: dow, hour, minute }
  }
  if (s.dayOfMonth !== undefined && s.dayOfMonth !== null && s.dayOfMonth !== '') {
    const dom = Number(s.dayOfMonth)
    if (!Number.isInteger(dom) || dom < 1 || dom > 31) throw new Error('每月几号需为 1-31')
    return { type: 'monthly', dayOfMonth: dom, hour, minute }
  }
  return { type: 'daily', hour, minute }
}

/** Polaris 定时任务 → v1 定时任务 */
export function mapCron(job, { timezone = DEFAULT_TZ } = {}) {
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
    scheduleText: cronScheduleText(job.schedule, timezone),
    nextRunAt: job.nextRunAt || null,
    last,
  }
}

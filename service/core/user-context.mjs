/**
 * 主人状态（user-context）。
 *
 * 把「主人在哪、在做什么、能不能打扰」记在一个小文件里，供日程提醒、
 * 主导联系和每轮对话上下文参考。
 *
 * 文件：data/users/<userId>/user-context.json
 * {
 *   updatedAt,
 *   location: { city, district, address, lat, lon, accuracyM, source, at },
 *   activity: { key, text, source, at, until, note },
 *   note, routine
 * }
 *
 * 写入来源：主人聊天里说的（source=user）→ 模型调 user_context 工具写；
 * 定时探测（source=probe）→ 模型判断后写；App 指令集成的定位（若接入）→ source=android。
 * 读的时候再按时间惰性推导 activity / availability / 当前日程，不额外定时改文件。
 */
import fs from 'node:fs'
import { userContextFile, ensureUserDirs } from './paths.mjs'

// 位置超过 2 小时视作过期（仍展示，但标注过期）
const LOCATION_STALE_MS = 2 * 3600_000
// 没有 until 的活动记录，3 小时内有效
const ACTIVITY_FRESH_MS = 3 * 3600_000

export const ACTIVITY_TEXT = {
  working: '上班',
  commuting: '通勤',
  eating: '吃饭',
  resting: '休息',
  leisure: '休闲',
  sleeping: '睡觉',
  busy: '忙（面试/考试/开会）',
  out: '外出办事',
  unknown: '未知',
}

export const ACTIVITY_KEYS = Object.keys(ACTIVITY_TEXT)

// 作息表默认值（可在 user-context.json 的 routine 里覆盖，或通过 user_context 工具改）。
// mode: work=工作日上班作息；free=休假/空档（工作日不再默认上班，白天按空闲处理）。
export const DEFAULT_ROUTINE = {
  mode: 'work',
  sleepStart: '23:30',
  sleepEnd: '07:00',
  workStart: '09:30',
  workEnd: '19:00',
  lunchStart: '12:00',
  lunchEnd: '14:00',
}

const ROUTINE_TIME_KEYS = ['sleepStart', 'sleepEnd', 'workStart', 'workEnd', 'lunchStart', 'lunchEnd']

function normalizeHm(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim())
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h < 0 || h > 23 || min < 0 || min > 59) return null
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`
}

function hmToMinutes(hm, fallback) {
  const s = normalizeHm(hm) || fallback
  const [h, m] = String(s).split(':').map(Number)
  return h * 60 + m
}

/** 把任意输入规整成完整作息配置：非法字段回退默认值。 */
export function normalizeRoutine(input) {
  const r = { ...DEFAULT_ROUTINE }
  if (input && typeof input === 'object') {
    if (input.mode === 'work' || input.mode === 'free') r.mode = input.mode
    for (const k of ROUTINE_TIME_KEYS) {
      const hm = normalizeHm(input[k])
      if (hm) r[k] = hm
    }
  }
  return r
}

// 日程标题命中这些词 → 正在做的事不便打扰（dnd）
const BUSY_SCHEDULE_RE = /面试|笔试|考试|答辩|开会|会议|签约|体检|汇报|培训|约谈/

const SOURCE_TEXT = {
  user: '主人说的',
  schedule: '日程',
  routine: '作息推算',
  probe: '定时探测',
  android: '手机定位',
  windows: '电脑定位',
  ip: 'IP 归属地',
  unknown: '未知',
}

const AVAIL_TEXT = {
  free: '可打扰',
  busy: '忙',
  dnd: '别打扰',
}

function emptyContext() {
  return { updatedAt: null, location: null, activity: null, note: '', routine: normalizeRoutine(null) }
}

export function readUserContext(dataDir, userId) {
  try {
    const raw = JSON.parse(fs.readFileSync(userContextFile(dataDir, userId), 'utf-8'))
    if (!raw || typeof raw !== 'object') return emptyContext()
    return {
      updatedAt: raw.updatedAt || null,
      location: raw.location && typeof raw.location === 'object' ? raw.location : null,
      activity: raw.activity && typeof raw.activity === 'object' ? raw.activity : null,
      note: typeof raw.note === 'string' ? raw.note : '',
      routine: normalizeRoutine(raw.routine),
    }
  } catch {
    return emptyContext()
  }
}

export function writeUserContext(dataDir, userId, ctx) {
  ensureUserDirs(dataDir, userId)
  fs.writeFileSync(userContextFile(dataDir, userId), JSON.stringify(ctx, null, 2), 'utf-8')
}

function pruneUndefined(obj) {
  const out = {}
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) out[k] = v
  }
  return out
}

/**
 * 合并更新。patch 形状：
 *   { location: {...}, activity: {...}, note: '...', routine: {...} }
 * activity/location 的 at 自动补当前时间（除非显式传入）。
 */
export function updateUserContext(dataDir, userId, patch = {}, { now = new Date() } = {}) {
  const ctx = readUserContext(dataDir, userId)
  const iso = now.toISOString()

  if (patch.location && typeof patch.location === 'object') {
    ctx.location = { ...(ctx.location || {}), ...pruneUndefined(patch.location), at: patch.location.at || iso }
  }
  if (patch.activity && typeof patch.activity === 'object') {
    const next = { ...(ctx.activity || {}), ...pruneUndefined(patch.activity), at: patch.activity.at || iso }
    if (!next.key) next.key = 'unknown'
    if (!next.text) next.text = ACTIVITY_TEXT[next.key] || ''
    ctx.activity = next
  }
  if (patch.note !== undefined) ctx.note = String(patch.note ?? '').slice(0, 500)
  if (patch.routine && typeof patch.routine === 'object') {
    ctx.routine = normalizeRoutine({ ...(ctx.routine || {}), ...patch.routine })
  }

  ctx.updatedAt = iso
  writeUserContext(dataDir, userId, ctx)
  return ctx
}

/** 按作息表推算此刻的默认活动（工作日/周末；mode=free 时工作日不再默认上班）。 */
export function routineFor(now = new Date(), routineInput = null) {
  const r = normalizeRoutine(routineInput)
  const mins = now.getHours() * 60 + now.getMinutes()
  const weekend = now.getDay() === 0 || now.getDay() === 6
  const sleepStart = hmToMinutes(r.sleepStart, DEFAULT_ROUTINE.sleepStart)
  const sleepEnd = hmToMinutes(r.sleepEnd, DEFAULT_ROUTINE.sleepEnd)
  const asleep = sleepStart > sleepEnd
    ? (mins >= sleepStart || mins < sleepEnd)
    : (mins >= sleepStart && mins < sleepEnd)
  if (asleep) return { key: 'sleeping', text: '睡觉' }
  if (weekend) return { key: 'leisure', text: '周末休闲' }
  const workStart = hmToMinutes(r.workStart, DEFAULT_ROUTINE.workStart)
  if (r.mode === 'free') {
    if (mins < workStart) return { key: 'resting', text: '起床/早餐' }
    if (mins < sleepStart) return { key: 'leisure', text: '休假' }
    return { key: 'leisure', text: '睡前' }
  }
  const lunchStart = hmToMinutes(r.lunchStart, DEFAULT_ROUTINE.lunchStart)
  const lunchEnd = hmToMinutes(r.lunchEnd, DEFAULT_ROUTINE.lunchEnd)
  const workEnd = hmToMinutes(r.workEnd, DEFAULT_ROUTINE.workEnd)
  if (mins < workStart) return { key: 'resting', text: '起床/早餐' }
  if (mins < lunchStart) return { key: 'working', text: '上班' }
  if (mins < lunchEnd) return { key: 'eating', text: '午饭/午休' }
  if (mins < workEnd) return { key: 'working', text: '上班' }
  if (mins < 23 * 60) return { key: 'leisure', text: '下班放松' }
  return { key: 'leisure', text: '睡前' }
}

function scheduleStartMs(s) {
  return Date.parse(s?.startAt)
}

/**
 * 惰性推导主人此刻状态：
 *  - activity：新鲜的活动记录（source=user/probe）> 正在进行的日程 > 作息兜底
 *  - availability：睡觉/正在进行面试类日程 → dnd；上班/忙 → busy；其余 free
 *  - currentSchedule：startAt 起 estimatedMinutes（默认 60）内视作正在进行
 *  - upcoming：未来 2 小时内的 pending 日程（最多 3 条）
 */
export function deriveUserContext(dataDir, userId, { now = new Date(), schedules = [] } = {}) {
  const ctx = readUserContext(dataDir, userId)
  const nowMs = now.getTime()
  const routine = routineFor(now, ctx.routine)

  const pending = (schedules || []).filter((s) => s.status === 'pending')
  const ongoing = (s) => {
    const start = scheduleStartMs(s)
    if (!Number.isFinite(start)) return false
    const durationMin = Number(s.estimatedMinutes) || 60
    const end = start + durationMin * 60_000
    return nowMs >= start && nowMs < end
  }
  const currentSchedule = pending.find(ongoing) || null
  const upcoming = pending
    .filter((s) => {
      const t = scheduleStartMs(s)
      return Number.isFinite(t) && t > nowMs && t <= nowMs + 2 * 3600_000
    })
    .sort((a, b) => scheduleStartMs(a) - scheduleStartMs(b))
    .slice(0, 3)

  let activity = null
  const a = ctx.activity
  if (a && a.key) {
    const at = Date.parse(a.at || '')
    const until = a.until ? Date.parse(a.until) : NaN
    const fresh = Number.isFinite(until)
      ? until > nowMs
      : (Number.isFinite(at) && nowMs - at < ACTIVITY_FRESH_MS)
    if (fresh) activity = { ...a, source: a.source || 'user' }
  }
  if (!activity && currentSchedule) {
    activity = { key: 'busy', text: currentSchedule.title, source: 'schedule', at: currentSchedule.startAt }
  }
  if (!activity) activity = { ...routine, source: 'routine' }

  let availability = 'free'
  if (activity.key === 'sleeping') availability = 'dnd'
  else if (currentSchedule && BUSY_SCHEDULE_RE.test(String(currentSchedule.title || ''))) availability = 'dnd'
  else if (activity.key === 'working' || activity.key === 'busy') availability = 'busy'

  const loc = ctx.location
  let location = null
  if (loc && (Number.isFinite(loc.lat) || loc.city)) {
    const at = Date.parse(loc.at || '')
    const ageMin = Number.isFinite(at) ? Math.max(0, Math.round((nowMs - at) / 60_000)) : null
    location = {
      ...loc,
      ageMin,
      stale: ageMin === null || ageMin * 60_000 > LOCATION_STALE_MS,
    }
  }

  return {
    location,
    activity,
    availability,
    currentSchedule,
    upcoming,
    routine,
    note: ctx.note || '',
  }
}

function formatAge(min) {
  if (min === null || min === undefined) return ''
  if (min < 1) return '刚刚'
  if (min < 60) return `${min}分钟前`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h}小时前`
  return `${Math.floor(h / 24)}天前`
}

function hmOf(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * 一行可读的主人状态（给 prompt 用）。
 * 例：`【主人状态】位置 北京市·昌平区（20分钟前）｜活动 上班（作息推算）｜可打扰 忙｜接下来：12:00 午饭`
 */
export function formatUserContextLine(dataDir, userId, { now = new Date(), schedules = [] } = {}) {
  try {
    const d = deriveUserContext(dataDir, userId, { now, schedules })
    const parts = []

    const loc = d.location
    if (loc) {
      const name = [loc.city, loc.district].filter(Boolean).join('·')
        || (Number.isFinite(loc.lat) ? `${loc.lat.toFixed(2)},${loc.lon.toFixed(2)}` : '未知')
      const age = loc.ageMin !== null && loc.ageMin !== undefined ? `（${formatAge(loc.ageMin)}）` : ''
      parts.push(`位置 ${name}${age}`)
    } else {
      parts.push('位置 未知')
    }

    const src = SOURCE_TEXT[d.activity?.source] || d.activity?.source || ''
    parts.push(`活动 ${d.activity?.text || '未知'}${src ? `（${src}）` : ''}`)
    parts.push(`可打扰 ${AVAIL_TEXT[d.availability] || d.availability}`)
    if (d.currentSchedule) parts.push(`当前日程「${d.currentSchedule.title}」`)
    if (d.upcoming.length) {
      parts.push(`接下来：${d.upcoming.map((s) => `${hmOf(s.startAt)} ${s.title}`).join('、')}`)
    }
    if (d.note) parts.push(`备注：${d.note}`)
    return `【主人状态】${parts.join('｜')}\n`
  } catch {
    return ''
  }
}

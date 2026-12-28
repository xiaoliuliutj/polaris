/**
 * 时区工具（零依赖，使用 Node 内置 Intl）
 *
 * 配置 scheduler.timezone（IANA 名称，如 Asia/Shanghai）生效后的统一时间口径：
 *   - 解析「无时区的本地时间字符串」（YYYY-MM-DD HH:mm / YYYY-MM-DD）→ 按配置时区换算成绝对时刻
 *   - 计算 daily / weekly 定时任务的下一次触发时刻（按配置时区的时/分/星期）
 * 与进程本地时区无关：服务器跑在 UTC 也能按北京时间触发。
 */

const formatterCache = new Map()

function getFormatter(tz) {
  if (!formatterCache.has(tz)) {
    formatterCache.set(tz, new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }))
  }
  return formatterCache.get(tz)
}

/** 时区名是否合法（IANA 名称） */
export function isValidTimezone(tz) {
  const name = String(tz || '').trim()
  if (!name) return false
  try {
    getFormatter(name).format(new Date())
    return true
  } catch {
    return false
  }
}

/** 取某个绝对时刻在指定时区下的日历字段（weekday: 0=周日 … 6=周六） */
export function zonedParts(date, tz) {
  const d = date instanceof Date ? date : new Date(date)
  const parts = getFormatter(tz).formatToParts(d)
  const map = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  const year = Number(map.year)
  const month = Number(map.month)
  const day = Number(map.day)
  const hour = Number(map.hour) % 24
  const minute = Number(map.minute)
  const second = Number(map.second)
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  return { year, month, day, hour, minute, second, weekday }
}

/** 日历日期加减天数（纯日历运算，不受时区影响） */
function addCivilDays(year, month, day, delta) {
  const t = new Date(Date.UTC(year, month - 1, day + delta))
  return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() }
}

/** 配置时区的本地日历时间 → 绝对时刻（Date）。按 Intl 的时区偏移迭代收敛，跨 DST 也成立。 */
export function zonedToInstant({ year, month, day, hour = 0, minute = 0, second = 0 }, tz) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second)
  let ts = guess
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(new Date(ts), tz)
    const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
    const offset = asUTC - ts
    const next = guess - offset
    if (next === ts) break
    ts = next
  }
  return new Date(ts)
}

const NAIVE_LOCAL_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/

/**
 * 解析时间输入：
 *   - 无时区的本地时间（"YYYY-MM-DD HH:mm" / "YYYY-MM-DD"）→ 按配置时区解释成绝对时刻
 *   - 带时区的字符串（Z / ±hh:mm）或其它 Date 可解析格式 → 按绝对时刻
 *   - Date 实例 → 原样拷贝
 * 返回 Date；非法输入返回 Invalid Date（调用方检查 NaN）。
 */
export function parseLocalDateTime(value, tz) {
  if (value instanceof Date) return new Date(value.getTime())
  const s = String(value ?? '').trim()
  if (!s) return new Date(NaN)
  const m = NAIVE_LOCAL_RE.exec(s)
  if (m) {
    const year = Number(m[1])
    const month = Number(m[2])
    const day = Number(m[3])
    const hour = m[4] === undefined ? 0 : Number(m[4])
    const minute = m[5] === undefined ? 0 : Number(m[5])
    const second = m[6] === undefined ? 0 : Number(m[6])
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return new Date(NaN)
    }
    const d = zonedToInstant({ year, month, day, hour, minute, second }, tz)
    // 校验日历日期真实存在（如 2026-02-30 会被 Date.UTC 滚动到 3 月）
    const p = zonedParts(d, tz)
    if (p.year !== year || p.month !== month || p.day !== day) return new Date(NaN)
    return d
  }
  return new Date(s)
}

/** 确定性伪随机（FNV-1a，0-1）：同一天同一个 key 得到同一个偏移，方便持久化 nextRunAt */
function hashRand(key) {
  let h = 2166136261
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return ((h >>> 0) % 1000000) / 1000000
}

function civilDayKey({ year, month, day }) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/**
 * 某一天的「每日随机」触发时刻（毫秒）：
 *   kind='wake'        → 配置时区 07:00 起 60 分钟内随机（起床窗口）
 *   kind='sleep-start' → 配置时区 23:00 起 30 分钟内随机（默认入睡窗口）
 */
function dailyRandomOn(day, kind, tz) {
  const key = civilDayKey(day)
  if (kind === 'wake') {
    const start = zonedToInstant({ ...day, hour: 7, minute: 0, second: 0 }, tz).getTime()
    return start + Math.floor(hashRand(`wake-${key}`) * 60 * 60_000)
  }
  const start = zonedToInstant({ ...day, hour: 23, minute: 0, second: 0 }, tz).getTime()
  return start + Math.floor(hashRand(`sleep-default-${key}`) * 30 * 60_000)
}

/** 某个（配置时区的）整点小时是否落在安静时段内（支持跨午夜，如 { start: 23, end: 7 }） */
function hourInQuiet(quiet, hour) {
  if (!quiet || quiet.start === undefined || quiet.end === undefined) return false
  if (quiet.start === quiet.end) return false
  if (quiet.start < quiet.end) return hour >= quiet.start && hour < quiet.end
  return hour >= quiet.start || hour < quiet.end
}

/**
 * 定时任务下一次触发时刻（ISO 字符串；idle 无固定时刻返回 null）：
 *   { type:'every', minutes } → from + minutes（绝对时间，与时区无关）
 *   { type:'daily', hour, minute } → 配置时区下一天的 hour:minute，且严格晚于 from
 *   { type:'weekly', dayOfWeek, hour, minute } → 配置时区下目标星期（0=周日）的 hour:minute，且严格晚于 from
 *   { type:'monthly', dayOfMonth, hour, minute } → 配置时区下目标几号；当月没有该日则落在月末
 *   { type:'hourly', minute } → 配置时区下每个小时的第 minute 分
 *   { type:'at', at } → 固定时刻本身（一次性，毫秒时间戳）
 *   { type:'dailyRandom', kind } → 每天在窗口内确定性随机一个时刻（见 dailyRandomOn）
 *   { type:'idle', idleHours } → null（空闲触发由调度器按最近用户消息时间判断）
 */
export function cronNextRun(schedule, from = new Date(), tz = 'Asia/Shanghai') {
  const base = from instanceof Date ? from : new Date(from)
  const s = schedule || {}
  if (s.type === 'idle') return null
  if (s.type === 'every') {
    const minutes = Math.max(1, Number(s.minutes) || 60)
    let ts = base.getTime() + minutes * 60000
    // 安静时段（可选）：落在安静时段内的触发点一路顺延到结束
    if (s.quietHours) {
      for (let i = 0; i < 24 * 60; i += 1) {
        const p0 = zonedParts(new Date(ts), tz)
        if (!hourInQuiet(s.quietHours, p0.hour)) break
        ts += minutes * 60000
      }
    }
    return new Date(ts).toISOString()
  }
  if (s.type === 'at') {
    const ms = Number(s.at)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null
  }
  const p = zonedParts(base, tz)

  if (s.type === 'dailyRandom') {
    const kind = s.kind === 'wake' ? 'wake' : 'sleep-start'
    let day = { year: p.year, month: p.month, day: p.day }
    for (let i = 0; i < 3; i++) {
      const ts = dailyRandomOn(day, kind, tz)
      if (ts > base.getTime()) return new Date(ts).toISOString()
      day = addCivilDays(day.year, day.month, day.day, 1)
    }
    return new Date(base.getTime() + 86400000).toISOString()
  }

  const hour = Math.max(0, Math.min(23, Number(s.hour) || 0))
  const minute = Math.max(0, Math.min(59, Number(s.minute) || 0))

  if (s.type === 'hourly') {
    let day = { year: p.year, month: p.month, day: p.day }
    let h = p.hour
    for (let i = 0; i < 48; i++) {
      const skipQuiet = s.quietHours && hourInQuiet(s.quietHours, h)
      const candidate = zonedToInstant({ ...day, hour: h, minute, second: 0 }, tz)
      if (!skipQuiet && candidate.getTime() > base.getTime()) return candidate.toISOString()
      h += 1
      if (h >= 24) {
        h = 0
        day = addCivilDays(day.year, day.month, day.day, 1)
      }
    }
    return new Date(base.getTime() + 3600000).toISOString()
  }

  if (s.type === 'monthly') {
    const dom = Math.max(1, Math.min(31, Number(s.dayOfMonth) || 1))
    let year = p.year
    let month = p.month
    for (let i = 0; i < 14; i++) {
      const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
      const day = Math.min(dom, daysInMonth)
      const candidate = zonedToInstant({ year, month, day, hour, minute, second: 0 }, tz)
      if (candidate.getTime() > base.getTime()) return candidate.toISOString()
      month += 1
      if (month > 12) { month = 1; year += 1 }
    }
    return new Date(base.getTime() + 28 * 86400000).toISOString()
  }

  if (s.type === 'weekly') {
    const target = Math.max(0, Math.min(6, Number(s.dayOfWeek) || 0))
    let delta = (target - p.weekday + 7) % 7
    for (let i = 0; i < 8; i++) {
      const c = addCivilDays(p.year, p.month, p.day, delta)
      const candidate = zonedToInstant({ ...c, hour, minute, second: 0 }, tz)
      if (candidate.getTime() > base.getTime()) return candidate.toISOString()
      delta += 7
    }
    return new Date(base.getTime() + 7 * 86400000).toISOString()
  }

  // daily
  let delta = 0
  for (let i = 0; i < 3; i++) {
    const c = addCivilDays(p.year, p.month, p.day, delta)
    const candidate = zonedToInstant({ ...c, hour, minute, second: 0 }, tz)
    if (candidate.getTime() > base.getTime()) return candidate.toISOString()
    delta += 1
  }
  return new Date(base.getTime() + 86400000).toISOString()
}

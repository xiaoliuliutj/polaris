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

/**
 * 定时任务下一次触发时刻（ISO 字符串）：
 *   { type:'every', minutes } → from + minutes（绝对时间，与时区无关）
 *   { type:'daily', hour, minute } → 配置时区下一天的 hour:minute，且严格晚于 from
 *   { type:'weekly', dayOfWeek, hour, minute } → 配置时区下目标星期（0=周日）的 hour:minute，且严格晚于 from
 */
export function cronNextRun(schedule, from = new Date(), tz = 'Asia/Shanghai') {
  const base = from instanceof Date ? from : new Date(from)
  if (schedule.type === 'every') {
    const minutes = Math.max(1, Number(schedule.minutes) || 60)
    return new Date(base.getTime() + minutes * 60000).toISOString()
  }
  const hour = Math.max(0, Math.min(23, Number(schedule.hour) || 0))
  const minute = Math.max(0, Math.min(59, Number(schedule.minute) || 0))
  const p = zonedParts(base, tz)

  if (schedule.type === 'weekly') {
    const target = Math.max(0, Math.min(6, Number(schedule.dayOfWeek) || 0))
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

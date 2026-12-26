/**
 * 日历 / 节日查询
 *   - queryCnCalendar：中国法定节假日与调休（NateScarlet/holiday-cn，多镜像容错，离线按周末降级）
 *   - queryFestival：世界各地公共假日（Nager.Date，20 国）+ 常见国际节日/纪念日
 */

const WEEK_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function todayInZone(timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date())
    return parts
  } catch {
    return new Date().toISOString().slice(0, 10)
  }
}

/** 解析 YYYY-MM-DD（或默认按 timeZone 取今天）→ { y, m, d, dateStr, weekday } */
export function parseYmd(input, timeZone = 'Asia/Shanghai') {
  const raw = input == null || String(input).trim() === '' ? todayInZone(timeZone) : String(input).trim()
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw)
  if (!m) throw new Error(`日期格式错误：${raw}（应为 YYYY-MM-DD）`)
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const check = new Date(Date.UTC(y, mo - 1, d))
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    throw new Error(`日期不存在：${raw}`)
  }
  const mm = String(mo).padStart(2, '0')
  const dd = String(d).padStart(2, '0')
  return { y, m: mo, d, dateStr: `${y}-${mm}-${dd}`, weekday: check.getUTCDay(), mm, dd }
}

// ── 中国法定日历 ──────────────────────────────────────────────────────────────

const CN_SOURCES = [
  (y) => `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${y}.json`,
  (y) => `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${y}.json`,
  (y) => `https://fastly.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${y}.json`,
  (y) => `https://gcore.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${y}.json`,
]

async function fetchCnYear(year, fetchImpl, timeoutMs) {
  let lastError = null
  for (const makeUrl of CN_SOURCES) {
    const url = makeUrl(year)
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = await res.json()
      return { json, source: url }
    } catch (err) {
      lastError = err
    }
  }
  throw new Error(`所有数据源均失败，最后错误：${lastError?.message || lastError}`)
}

export async function queryCnCalendar({ date, timeZone = 'Asia/Shanghai', fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const p = parseYmd(date, timeZone)
  let days = []
  let source = ''
  try {
    const r = await fetchCnYear(p.y, fetchImpl, timeoutMs)
    days = Array.isArray(r.json?.days) ? r.json.days : []
    source = r.source
  } catch (err) {
    const isWorkday = p.weekday !== 0 && p.weekday !== 6
    return {
      date: p.dateStr,
      weekday: WEEK_NAMES[p.weekday],
      isWorkday,
      isMakeupWork: false,
      dayType: isWorkday ? 'normal_workday' : 'normal_weekend',
      holidayName: null,
      summary: `【离线判断】按星期推算：${isWorkday ? '工作日' : '周末'}（⚠️ 无法获取节假日数据，可能不准）`,
      warning: `获取节假日数据失败：${err.message}`,
    }
  }

  const record = days.find((d) => d.date === p.dateStr)
  let dayType
  let isWorkday
  let isMakeupWork = false
  let holidayName = null
  let summary
  if (record) {
    holidayName = record.name || null
    if (record.isOffDay) {
      dayType = 'holiday'
      isWorkday = false
      summary = `【法定假日】${holidayName}，休息日`
    } else {
      dayType = 'makeup_workday'
      isWorkday = true
      isMakeupWork = true
      summary = `【调休上班】${holidayName}假期前/后调休，今天需要上班`
    }
  } else if (p.weekday === 0 || p.weekday === 6) {
    dayType = 'normal_weekend'
    isWorkday = false
    summary = '【普通周末】正常休息日'
  } else {
    dayType = 'normal_workday'
    isWorkday = true
    summary = '【普通工作日】正常上班'
  }
  return {
    date: p.dateStr,
    weekday: WEEK_NAMES[p.weekday],
    isWorkday,
    isMakeupWork,
    dayType,
    holidayName,
    summary,
    source,
  }
}

// ── 节日查询 ──────────────────────────────────────────────────────────────────

const COUNTRIES = ['CN', 'US', 'GB', 'JP', 'KR', 'DE', 'FR', 'IT', 'ES', 'RU', 'IN', 'BR', 'CA', 'AU', 'SG', 'TH', 'VN', 'MX', 'TR', 'ZA']

const OBSERVANCES = {
  '02-14': '情人节',
  '03-08': '国际妇女节',
  '03-14': '白色情人节',
  '03-15': '国际消费者权益日',
  '03-22': '世界水日',
  '04-01': '愚人节',
  '04-22': '世界地球日',
  '04-23': '世界读书日',
  '05-04': '五四青年节',
  '05-31': '世界无烟日',
  '06-05': '世界环境日',
  '08-12': '国际青年日',
  '09-10': '教师节',
  '09-21': '国际和平日',
  '10-16': '世界粮食日',
  '10-31': '万圣节',
  '11-11': '双十一购物节',
  '11-19': '世界厕所日',
  '12-01': '世界艾滋病日',
  '12-05': '国际志愿人员日',
  '12-24': '平安夜',
  '12-31': '跨年夜',
}

function nthSundayOfMonth(year, month, n) {
  let count = 0
  for (let day = 1; day <= 31; day++) {
    const cur = new Date(Date.UTC(year, month - 1, day))
    if (cur.getUTCMonth() !== month - 1) break
    if (cur.getUTCDay() === 0) {
      count++
      if (count === n) return day
    }
  }
  return -1
}

async function fetchCountryHolidays(year, code, fetchImpl, timeoutMs) {
  try {
    const res = await fetchImpl(`https://date.nager.at/api/v3/PublicHolidays/${year}/${code}`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return []
    const data = await res.json()
    return Array.isArray(data) ? data : []
  } catch {
    return []
  }
}

export async function queryFestival({ date, timeZone = 'Asia/Shanghai', fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const p = parseYmd(date, timeZone)
  const results = await Promise.all(COUNTRIES.map((code) => fetchCountryHolidays(p.y, code, fetchImpl, timeoutMs)))

  const map = new Map()
  results.forEach((list, i) => {
    const code = COUNTRIES[i]
    for (const h of list) {
      if (!h || h.date !== p.dateStr) continue
      const key = h.name || h.localName || 'Holiday'
      if (!map.has(key)) map.set(key, { name: key, localName: h.localName || '', countries: new Set() })
      map.get(key).countries.add(code)
    }
  })
  const publicHolidays = [...map.values()].map((h) => ({
    name: h.name,
    localName: h.localName,
    countries: [...h.countries],
  }))

  const observances = []
  const mmdd = `${p.mm}-${p.dd}`
  if (OBSERVANCES[mmdd]) observances.push(OBSERVANCES[mmdd])
  if (p.mm === '05' && p.d === nthSundayOfMonth(p.y, 5, 2)) observances.push('母亲节')
  if (p.mm === '06' && p.d === nthSundayOfMonth(p.y, 6, 3)) observances.push('父亲节')

  return {
    date: p.dateStr,
    weekday: WEEK_NAMES[p.weekday],
    publicHolidays,
    observances,
    note: publicHolidays.length === 0 && observances.length === 0
      ? '今天没有查到的节日或纪念日'
      : `共 ${publicHolidays.length} 个公共假日、${observances.length} 个国际纪念日`,
  }
}

/**
 * 时区冒烟：scheduler.timezone 生效（与进程本地时区无关）。
 * 直接验证 tz 工具 + schedule-store / cron-store 的时区口径（秒级，不启动服务）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseLocalDateTime, cronNextRun, zonedParts, isValidTimezone } from '../service/core/tz.mjs'
import { ScheduleStore } from '../service/core/schedule-store.mjs'
import { CronStore, computeNextRun } from '../service/core/cron-store.mjs'

const tz = 'Asia/Shanghai'
let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

check('时区名校验', isValidTimezone('Asia/Shanghai') && !isValidTimezone('Not/AZone'))

// 无时区的本地时间按配置时区解释
const cst = parseLocalDateTime('2026-12-28 08:50', tz)
check('本地时间 → 绝对时刻（北京 08:50 = UTC 00:50）', cst.toISOString() === '2026-12-28T00:50:00.000Z', cst.toISOString())
const iso = parseLocalDateTime('2026-12-28T00:50:00.000Z', tz)
check('带 Z 的时间按绝对时刻', iso.toISOString() === '2026-12-28T00:50:00.000Z', iso.toISOString())
const dayOnly = parseLocalDateTime('2026-12-28', tz)
check('纯日期按配置时区零点', dayOnly.toISOString() === '2026-12-27T16:00:00.000Z', dayOnly.toISOString())
check('非法日期拒绝', Number.isNaN(parseLocalDateTime('2026-02-30 10:00', tz).getTime()))

// daily 09:00（北京）= 01:00Z
const daily = { type: 'daily', hour: 9, minute: 0 }
const d1 = cronNextRun(daily, new Date('2026-12-26T00:00:00Z'), tz)
check('daily 09:00 北京 = 01:00Z', d1 === '2026-12-26T01:00:00.000Z', d1)
const d2 = cronNextRun(daily, new Date('2026-12-26T01:00:01Z'), tz)
check('daily 过点后顺延次日', d2 === '2026-12-27T01:00:00.000Z', d2)
const d3 = cronNextRun(daily, new Date('2026-12-26T01:00:00Z'), tz)
check('daily 恰好在触发点 → 次日', d3 === '2026-12-27T01:00:00.000Z', d3)

// weekly 周一 09:00，从周六出发
const weekly = { type: 'weekly', dayOfWeek: 1, hour: 9, minute: 0 }
const w1 = cronNextRun(weekly, new Date('2026-12-26T03:00:00Z'), tz)
check('weekly 周一 09:00 北京', w1 === '2026-12-28T01:00:00.000Z', w1)

// DST：纽约 2026-03-08 进入夏令时，09:00 从 14:00Z 变 13:00Z
const ny = cronNextRun(daily, new Date('2026-03-07T15:00:00Z'), 'America/New_York')
check('DST 跨天（America/New_York）', ny === '2026-03-08T13:00:00.000Z', ny)

// every 不受时区影响
const ev = cronNextRun({ type: 'every', minutes: 15 }, new Date('2026-12-26T00:00:00Z'), tz)
check('every 15 分钟', ev === '2026-12-26T00:15:00.000Z', ev)

// schedule-store / cron-store 用配置时区
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-tz-'))
try {
  const ss = new ScheduleStore(tmp, { timezone: tz })
  const item = ss.create('u1', { title: '时区日程', startAt: '2026-12-28 08:50', remindBeforeMinutes: 60 })
  check('ScheduleStore 本地时间按配置时区', item.startAt === '2026-12-28T00:50:00.000Z', item.startAt)
  check('ScheduleStore remindAt 提前 60 分钟', item.remindAt === '2026-12-27T23:50:00.000Z', item.remindAt)

  const cs = new CronStore(tmp, { timezone: tz })
  const job = cs.create('u1', { prompt: '测试', schedule: daily })
  const p = zonedParts(new Date(job.nextRunAt), tz)
  check('CronStore nextRunAt 落在配置时区 09:00', p.hour === 9 && p.minute === 0, JSON.stringify(p))
  check('computeNextRun 默认委托时区口径', computeNextRun(daily, new Date('2026-12-26T00:00:00Z'), tz) === '2026-12-26T01:00:00.000Z')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1

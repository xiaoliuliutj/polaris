/**
 * 时区冒烟：scheduler.timezone 生效（与进程本地时区无关）。
 * 直接验证 tz 工具 + schedule-store / cron-store 的时区口径（秒级，不启动服务）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseLocalDateTime, cronNextRun, zonedParts, isValidTimezone } from '../service/core/tz.mjs'
import {
  ScheduleStore,
  computeFirstConfirmAtMs,
  computeSkippedConfirmAtMs,
} from '../service/core/schedule-store.mjs'
import { CronStore, computeNextRun, normalizeSchedule } from '../service/core/cron-store.mjs'
import { SessionStore } from '../service/core/session-store.mjs'
import { DeliveryStore } from '../service/core/delivery-store.mjs'
import { Scheduler } from '../service/core/scheduler.mjs'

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

// hourly + quietHours：安静时段（如 23-7）内不触发，顺延到次日第一个非安静整点
const quietHourly = { type: 'hourly', minute: 23, quietHours: { start: 23, end: 7 } }
const q1 = cronNextRun(quietHourly, new Date('2026-12-28T22:50:00+08:00'), tz)
check('hourly 安静时段跨午夜顺延（22:50 → 次日 07:23）', q1 === '2026-12-28T23:23:00.000Z', q1)
const q2 = cronNextRun(quietHourly, new Date('2026-12-29T06:50:00+08:00'), tz)
check('hourly 安静时段尾段顺延（06:50 → 07:23）', q2 === '2026-12-28T23:23:00.000Z', q2)
const q3 = cronNextRun(quietHourly, new Date('2026-12-28T14:44:00+08:00'), tz)
check('hourly 非安静时段照常（14:44 → 15:23）', q3 === '2026-12-28T07:23:00.000Z', q3)
const qn = normalizeSchedule({ type: 'hourly', minute: 23, quietHours: { start: 23, end: 7 } })
check('hourly quietHours 归一化保留', qn.quietHours?.start === 23 && qn.quietHours?.end === 7, JSON.stringify(qn))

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

// hourly：每小时第 20 分
const hourly = { type: 'hourly', minute: 20 }
const h1 = cronNextRun(hourly, new Date('2026-12-26T02:00:00Z'), tz) // 北京 10:00 → 10:20
check('hourly 10:00 → 10:20 北京', h1 === '2026-12-26T02:20:00.000Z', h1)
const h2 = cronNextRun(hourly, new Date('2026-12-26T02:21:00Z'), tz) // 北京 10:21 → 11:20
check('hourly 过点后顺延下一小时', h2 === '2026-12-26T03:20:00.000Z', h2)

// monthly：15 号 08:05；31 号在当月没有该日时落在月末
const monthly = { type: 'monthly', dayOfMonth: 15, hour: 8, minute: 5 }
const m1 = cronNextRun(monthly, new Date('2026-12-26T03:00:00Z'), tz)
check('monthly 15 日 08:05 → 次年 1-15', m1 === '2027-01-15T00:05:00.000Z', m1)
const monthly31 = { type: 'monthly', dayOfMonth: 31, hour: 9, minute: 0 }
const m2 = cronNextRun(monthly31, new Date('2027-01-31T01:00:01Z'), tz) // 1-31 北京 09:00:01，已过点
check('monthly 31 号当月没有该日 → 2 月末', m2 === '2027-02-28T01:00:00.000Z', m2)

// at 一次性：返回目标时刻本身
const atMs = Date.parse('2026-12-27T02:00:00.000Z')
check('at 一次性返回目标时刻', cronNextRun({ type: 'at', at: atMs }, new Date('2026-12-26T00:00:00Z'), tz) === '2026-12-27T02:00:00.000Z')

// idle：没有固定时刻
check('idle 无固定 nextRun', cronNextRun({ type: 'idle', idleHours: 2 }, new Date('2026-12-26T00:00:00Z'), tz) === null)

// dailyRandom：起床 07:00-08:00 / 入睡 23:00-23:30，同一天确定性
const wakeA = cronNextRun({ type: 'dailyRandom', kind: 'wake' }, new Date('2026-12-26T00:00:00Z'), tz)
const wakeB = cronNextRun({ type: 'dailyRandom', kind: 'wake' }, new Date('2026-12-26T00:00:00Z'), tz)
const wp = zonedParts(new Date(wakeA), tz)
check('dailyRandom wake 落在 07:00-08:00 且确定性', wakeA === wakeB && wp.hour === 7, wakeA)
const sleepA = cronNextRun({ type: 'dailyRandom', kind: 'sleep-start' }, new Date('2026-12-26T00:00:00Z'), tz)
const sp = zonedParts(new Date(sleepA), tz)
check('dailyRandom sleep-start 落在 23:00-23:30', sp.hour === 23 && sp.minute < 30, sleepA)

// 日程完成确认也必须按配置时区避开深夜，并把跳过确认排到次日 10:00。
const nyLate = computeFirstConfirmAtMs({
  startAt: '2026-12-28T03:00:00.000Z',
  expectedDoneAt: '2026-12-28T04:00:00.000Z',
  remindBeforeMinutes: 0,
}, 'America/New_York')
const nyLateParts = zonedParts(new Date(nyLate), 'America/New_York')
check('完成确认避开配置时区深夜', nyLateParts.year === 2026 && nyLateParts.month === 12 && nyLateParts.day === 28 && nyLateParts.hour === 8 && nyLateParts.minute === 30, new Date(nyLate).toISOString())

const nySkipped = computeSkippedConfirmAtMs(Date.parse('2026-12-28T23:00:00.000Z'), 'America/New_York')
const nySkippedParts = zonedParts(new Date(nySkipped), 'America/New_York')
check('跳过确认排到配置时区次日 10:00', nySkippedParts.year === 2026 && nySkippedParts.month === 12 && nySkippedParts.day === 29 && nySkippedParts.hour === 10 && nySkippedParts.minute === 0, new Date(nySkipped).toISOString())

// schedule-store / cron-store 用配置时区
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-tz-'))
try {
  const ss = new ScheduleStore(tmp, { timezone: tz })
  const item = ss.create('u1', { title: '时区日程', startAt: '2026-12-28 08:50', remindBeforeMinutes: 60 })
  check('ScheduleStore 本地时间按配置时区', item.startAt === '2026-12-28T00:50:00.000Z', item.startAt)
  check('ScheduleStore remindAt 提前 60 分钟', item.remindAt === '2026-12-27T23:50:00.000Z', item.remindAt)

  const nyStore = new ScheduleStore(tmp, { timezone: 'America/New_York' })
  const nyItem = nyStore.create('u-ny', {
    title: '纽约确认时区',
    startAt: '2026-12-28T03:00:00.000Z',
    expectedDoneAt: '2026-12-28T04:00:00.000Z',
  })
  const nyItemNext = zonedParts(new Date(nyItem.nextConfirmAt), 'America/New_York')
  check('ScheduleStore 完成确认使用配置时区', nyItemNext.hour === 8 && nyItemNext.minute === 30, nyItem.nextConfirmAt)

  const cs = new CronStore(tmp, { timezone: tz })
  const job = cs.create('u1', { prompt: '测试', schedule: daily })
  const p = zonedParts(new Date(job.nextRunAt), tz)
  check('CronStore nextRunAt 落在配置时区 09:00', p.hour === 9 && p.minute === 0, JSON.stringify(p))
  check('computeNextRun 默认委托时区口径', computeNextRun(daily, new Date('2026-12-26T00:00:00Z'), tz) === '2026-12-26T01:00:00.000Z')

  const monthlyJob = cs.create('u1', { prompt: '每月', schedule: { type: 'monthly', dayOfMonth: 1, hour: 9, minute: 0 } })
  check('CronStore 接受 monthly 规则', !!monthlyJob.nextRunAt && zonedParts(new Date(monthlyJob.nextRunAt), tz).day === 1, monthlyJob.nextRunAt)
  const idleJob = cs.create('u1', { prompt: '空闲', schedule: { type: 'idle', idleHours: 2, refireHours: 4 } })
  check('CronStore 接受 idle 规则且 nextRunAt 为空', idleJob.nextRunAt === null && idleJob.schedule.idleHours === 2)
  const randomJob = cs.create('u1', { prompt: '起床', schedule: { type: 'dailyRandom', kind: 'wake' } })
  check('CronStore 接受 dailyRandom 规则', !!randomJob.nextRunAt)
  let badSchedule = false
  try { cs.create('u1', { prompt: 'x', schedule: { type: 'weekly', dayOfWeek: 9, hour: 8, minute: 0 } }) } catch { badSchedule = true }
  check('CronStore 拒绝非法 schedule', badSchedule)
  let badAt = false
  try { cs.create('u1', { prompt: 'x', schedule: { type: 'at', at: 'nope' } }) } catch { badAt = true }
  check('CronStore 拒绝非法一次性时间', badAt)

  // 一次性：到点 due，过期超过 2 小时不补发并清理
  const atJob = cs.create('u1', { prompt: '一次性', schedule: { type: 'at', at: Date.now() + 3600_000 } })
  check('at 任务未到点不触发', cs.due('u1', new Date(), {}).every((j) => j.id !== atJob.id))
  check('at 任务到点触发', cs.due('u1', new Date(atJob.schedule.at + 1000), {}).some((j) => j.id === atJob.id))
  const dueSkipped = cs.due('u1', new Date(atJob.schedule.at + 3 * 3600_000), {})
  check('at 任务过期 >2h 不补发并清理', dueSkipped.every((j) => j.id !== atJob.id) && !cs.get('u1', atJob.id))

  // 空闲触发：按最近用户互动时间 + 再次触发间隔
  const nowMs = Date.now()
  check('idle 刚互动过不触发', cs.due('u1', new Date(nowMs), { lastActivity: nowMs - 3600_000 }).every((j) => j.id !== idleJob.id))
  check('idle 空闲满 2 小时触发', cs.due('u1', new Date(nowMs), { lastActivity: nowMs - 3 * 3600_000 }).some((j) => j.id === idleJob.id))
  cs.markRun('u1', idleJob.id, 'running', new Date(nowMs))
  check('idle 触发后按再次间隔 4 小时排下一次', cs.get('u1', idleJob.id).nextRunAt === new Date(nowMs + 4 * 3600_000).toISOString())
  check('idle 再次间隔内不重复触发', cs.due('u1', new Date(nowMs + 3600_000), { lastActivity: nowMs - 3 * 3600_000 }).every((j) => j.id !== idleJob.id))

  // 调度器：一次性任务执行后删除；空闲任务只看用户消息时间，触发一次后按间隔等待
  const schedSessions = new SessionStore(tmp)
  schedSessions.append('u2', 'default', {
    type: 'user',
    role: 'user',
    text: '几小时前说的话',
    timestamp: new Date(nowMs - 6 * 3600_000).toISOString(),
  })
  const schedCron = new CronStore(tmp, { timezone: tz })
  schedCron.create('u2', { id: 'at-once', prompt: '一次性到点', schedule: { type: 'at', at: nowMs - 1000 } })
  schedCron.create('u2', { id: 'idle-5h', prompt: '空闲触发', schedule: { type: 'idle', idleHours: 5 } })
  const fired = []
  const sched = new Scheduler({
    config: { scheduler: { timezone: tz } },
    auth: { users: [{ id: 'u2' }] },
    scheduleStore: new ScheduleStore(tmp, { timezone: tz }),
    cronStore: schedCron,
    deliveryStore: new DeliveryStore(tmp),
    sessionStore: schedSessions,
    conversation: {
      runTurn: async ({ text }) => {
        fired.push(text)
        return { ok: true, message: { text: `完成：${text}` } }
      },
    },
    events: { hasClients: () => false, emit: () => {} },
    logger: { log: () => {}, error: () => {} },
  })
  await sched._tickUser('u2', new Date(nowMs))
  check('调度器：一次性任务执行后自动删除', fired.includes('一次性到点') && !schedCron.get('u2', 'at-once'), JSON.stringify(fired))
  check('调度器：空闲任务按用户互动时间触发', fired.includes('空闲触发') && String(schedCron.get('u2', 'idle-5h')?.lastResult || '').startsWith('完成'), JSON.stringify(fired))
  await sched._tickUser('u2', new Date(nowMs + 60_000))
  check('调度器：空闲任务间隔内不重复触发', fired.filter((t) => t === '空闲触发').length === 1, JSON.stringify(fired))
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1

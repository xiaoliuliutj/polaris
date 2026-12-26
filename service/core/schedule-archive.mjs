/**
 * 日程归档：终态日程（完成 / 取消 / 已停问的未确定）写进长期记忆「日程」区，
 * 超出上限（默认 30 条）的完整记录落进 data/users/<uid>/日程历史.md，并从 schedules.json 移出。
 *
 * 三区（同一条日程任一时刻只在一个区）：
 *   1. 活着的日程：data/users/<uid>/schedules.json
 *   2. 长期记忆「日程」区：最近 30 条终态日程（type=schedule，带 refs: ['schedule:<id>'] 与 data）
 *   3. 日程历史：data/users/<uid>/日程历史.md（Markdown 表格，按日程 id 去重）
 */
import fs from 'node:fs'
import { ensureUserDirs, scheduleHistoryFile } from './paths.mjs'
import { newId } from '../../packages/shared/ids.mjs'

const MAX_ENTRIES = 30
const HISTORY_HEADER = [
  '# 日程历史',
  '',
  '| 日程时间 | 标题 | 状态 | 结束时间 | 结果/备注 |',
  '| --- | --- | --- | --- | --- |',
]

function pad(n) {
  return String(n).padStart(2, '0')
}

function formatWhen(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso || '')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function cleanCell(text) {
  return String(text || '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim()
}

function formatRow(schedule) {
  const title = cleanCell(schedule.title)
  const outcome = cleanCell(schedule.outcome)
  const notes = cleanCell(schedule.notes)
  const cancelled = schedule.status === 'cancelled'
  const detail = [
    !cancelled && outcome ? `结果：${outcome}` : '',
    notes ? `备注：${notes}` : '',
  ].filter(Boolean).join('；')
  const tag = schedule.id ? ` <!-- schedule:${schedule.id} -->` : ''
  const status = cancelled
    ? '已取消'
    : (schedule.status === 'unconfirmed' ? '未确定' : '已完成')
  const endAt = schedule.doneAt || schedule.confirmStoppedAt || ''
  return `| ${formatWhen(schedule.startAt)} | ${title}${tag} | ${status} | ${endAt ? formatWhen(endAt) : '—'} | ${detail} |`
}

/** 追加完整记录到日程历史（按 id 去重，重复调用安全）；返回实际追加行数 */
export function appendScheduleHistory(dataDir, userId, schedules = []) {
  const items = (Array.isArray(schedules) ? schedules : []).filter((item) => item && item.id && item.startAt)
  if (!items.length) return 0
  ensureUserDirs(dataDir, userId)
  const file = scheduleHistoryFile(dataDir, userId)
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : ''
  const rows = []
  for (const item of items) {
    const tag = `<!-- schedule:${item.id} -->`
    if (current.includes(tag) || rows.some((row) => row.includes(tag))) continue
    rows.push(formatRow(item))
  }
  if (!rows.length) return 0
  const base = current.trim() ? current.replace(/\s+$/, '') : HISTORY_HEADER.join('\n')
  fs.writeFileSync(file, `${base}\n${rows.join('\n')}\n`, 'utf-8')
  return rows.length
}

export function isSettledSchedule(item) {
  if (!item) return false
  if (item.status === 'done' || item.status === 'cancelled') return true
  return item.status === 'unconfirmed' && !!item.confirmStoppedAt
}

export function scheduleMemoryContent(schedule) {
  const title = String(schedule.title || '').trim().slice(0, 80)
  const when = formatWhen(schedule.startAt)
  if (schedule.status === 'done') {
    const outcome = String(schedule.outcome || '').trim().slice(0, 120)
    const doneAt = schedule.doneAt ? `，完成于 ${formatWhen(schedule.doneAt)}` : ''
    return `${when} ${title}（已完成${doneAt}${outcome ? `：${outcome}` : ''}）`
  }
  if (schedule.status === 'cancelled') return `${when} ${title}（已取消）`
  if (schedule.status === 'unconfirmed') {
    const outcome = String(schedule.outcome || '').trim().slice(0, 120)
    return `${when} ${title}（未确定${outcome ? `：${outcome}` : ''}）`
  }
  return `${when} ${title}（待办）`
}

function doneTime(schedule) {
  return Date.parse(schedule.doneAt || schedule.confirmStoppedAt || schedule.startAt) || 0
}

function pickData(schedule) {
  return {
    id: schedule.id,
    title: schedule.title,
    notes: schedule.notes || '',
    startAt: schedule.startAt,
    doneAt: schedule.doneAt || schedule.confirmStoppedAt || null,
    confirmStoppedAt: schedule.confirmStoppedAt || null,
    outcome: schedule.outcome || '',
    priority: schedule.priority || 'normal',
    status: schedule.status === 'cancelled'
      ? 'cancelled'
      : (schedule.status === 'unconfirmed' ? 'unconfirmed' : 'done'),
  }
}

function hasScheduleRef(entry) {
  return entry.type === 'schedule' || (Array.isArray(entry.refs) && entry.refs.some((ref) => String(ref).startsWith('schedule:')))
}

/**
 * 同步日程归档（幂等）：终态日程 → 长期记忆（最多 30 条）/ 日程历史 → 从 schedules.json 移出。
 * memory 缺失时只做移出? 为安全起见，没有 memory 时整步跳过。
 */
export function syncScheduleArchive({ scheduleStore, memory, dataDir }, userId, { now = new Date() } = {}) {
  if (!scheduleStore || !memory) return { archived: 0, historyAdded: 0 }
  const schedules = scheduleStore.list(userId, { includeDone: true, includeCancelled: true })
  const settled = schedules.filter(isSettledSchedule)
  const entries = memory.list(userId)
  const scheduleEntries = entries.filter(hasScheduleRef)
  const archived = scheduleEntries.filter((entry) => entry.data && entry.data.id)
  const archivedIds = new Set(archived.map((entry) => entry.data.id))
  const fresh = settled.filter((item) => !archivedIds.has(item.id))

  const pool = [
    ...fresh.map((schedule) => ({
      schedule,
      entry: scheduleEntries.find((entry) => (entry.refs || []).includes(`schedule:${schedule.id}`)),
    })),
    ...archived.map((entry) => ({ schedule: entry.data, entry })),
  ].sort((a, b) => doneTime(b.schedule) - doneTime(a.schedule))

  const keep = pool.slice(0, MAX_ENTRIES)
  const overflow = pool.slice(MAX_ENTRIES)
  const historyAdded = appendScheduleHistory(dataDir, userId, overflow.map((item) => item.schedule))

  const iso = now.toISOString()
  const nextEntries = keep.map(({ schedule, entry }) => ({
    id: entry?.id || newId('mem'),
    type: 'schedule',
    refs: [`schedule:${schedule.id}`],
    content: scheduleMemoryContent(schedule),
    data: pickData(schedule),
    mentions: entry?.mentions || 1,
    lastMentioned: entry?.lastMentioned || iso,
    createdAt: entry?.createdAt || iso,
  }))
  memory.replaceWhere(userId, hasScheduleRef, nextEntries)

  let removed = 0
  for (const item of settled) {
    if (scheduleStore.delete(userId, item.id)) removed += 1
  }
  return { archived: nextEntries.length, historyAdded, removed }
}

/**
 * 心情状态机（纯代码管理，定义在 core/state-machine.json）。
 *
 * 三个属性：mood(-2~2) / energy(0~100) / affection(0~100)
 *   - 状态由属性派生：7 档心情 + 修饰状态（睡眠中/睡眠被打断/起床气/困倦/没劲/元气满满）
 *   - 事件表驱动属性变化（stateEvent），带最近事件记忆
 *   - 时间规则（睡眠结算/精力消耗/心情漂移/夜间打断）全部惰性结算：
 *     读状态时按时间戳补算，不依赖定时器
 *   - 每轮由 prepareState() 生成「内部状态」注入文本
 *   - 每用户运行时状态在 workspace/state.json；旧 mood.json 自动迁移
 */

import fs from 'fs'
import path from 'path'
import { userDir, ensureDir } from './paths.mjs'

const DEF_FILE = path.join(import.meta.dirname, 'state-machine.json')
const HOUR = 3600_000
const MINUTE = 60_000

let defCache = new Map() // file → { mtimeMs, def }
let lastWarn = ''

/** 定义文件读不到时的内置兜底：只保证状态机能运行，不追求表现力 */
export const FALLBACK_DEFINITION = Object.freeze({
  version: 0,
  description: '内置兜底定义（state-machine.json 缺失或损坏时使用）',
  attributes: {
    mood: { min: -2, max: 2, default: 0 },
    energy: { min: 0, max: 100, default: 80 },
    affection: { min: 0, max: 100, default: 50 },
  },
  states: [{ id: 'calm', label: '平静', min: -2 }],
  modifiers: [],
  affectionLevels: [],
  events: {},
  rules: {},
  styleWheel: {},
  globalGuidance: [],
})

/**
 * 读取并缓存状态机定义。
 * 文件暂时缺失/损坏（git 切分支、写到一半、部署漏文件）不能让调用方崩溃：
 * 有上次有效定义就沿用，否则退回内置兜底定义，只记一条日志。
 */
export function readDefinition(file = DEF_FILE) {
  const cached = defCache.get(file)
  try {
    const st = fs.statSync(file)
    if (cached && cached.mtimeMs === st.mtimeMs) return cached.def
    const def = JSON.parse(fs.readFileSync(file, 'utf-8'))
    validateDefinition(def)
    defCache.set(file, { mtimeMs: st.mtimeMs, def })
    lastWarn = ''
    return def
  } catch (err) {
    const why = err?.code || err?.message || String(err)
    if (cached?.def) {
      warnOnce(`cached:${file}:${why}`, `状态机定义读取失败（${why}），继续使用上次有效定义`)
      return cached.def
    }
    warnOnce(`fallback:${file}:${why}`, `状态机定义读取失败（${why}），使用内置兜底定义`)
    return FALLBACK_DEFINITION
  }
}

function warnOnce(key, message) {
  if (lastWarn === key) return
  lastWarn = key
  console.error(`[state] ${message}`)
}

export function validateDefinition(def) {
  if (!def || typeof def !== 'object') throw new Error('状态机定义不是对象')
  if (!def.attributes?.mood || !def.attributes?.energy || !def.attributes?.affection) {
    throw new Error('状态机定义缺少 attributes(mood/energy/affection)')
  }
  if (!Array.isArray(def.states) || !def.states.length) throw new Error('状态机定义缺少 states')
  if (!def.events || typeof def.events !== 'object') throw new Error('状态机定义缺少 events')
  for (const s of def.states) {
    if (!s.id || !s.label || typeof s.min !== 'number') throw new Error(`state 定义不完整: ${JSON.stringify(s)}`)
  }
  return true
}

function clampAttr(attr, value, def) {
  const a = def.attributes[attr]
  const n = Number(value)
  if (!Number.isFinite(n)) return a.default ?? 0
  return Math.max(a.min, Math.min(a.max, n))
}

export function clampMood(value, def) {
  return clampAttr('mood', value, def)
}

// ── 睡眠窗口（确定性哈希，同一天一致） ─────────────────────────────────────

function dayKey(d) {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

function hashRand(key) {
  let h = 2166136261
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return ((h >>> 0) % 1000000) / 1000000
}

function dayStart(d) {
  const x = new Date(d)
  x.setHours(0, 0, 0, 0)
  return x
}

/** 某天的自然起床时刻：wakeStartHour 起 wakeSpanMin 分钟内随机（日期哈希，同一天一致） */
export function wakeTimeOn(day = new Date(), def = null) {
  const d = def || readDefinition()
  const sr = d.rules?.sleep || {}
  const base = dayStart(day)
  const wake = base.getTime()
    + (Number(sr.wakeStartHour) || 7) * HOUR
    + hashRand(`wake-${dayKey(base)}`) * (Number(sr.wakeSpanMin) || 60) * MINUTE
  return { base, wake }
}

/**
 * 没有"晚上干活"安排时的默认入睡时刻：前一晚 defaultStartHour（默认 23）点起
 * defaultStartSpanMin（默认 30）分钟内随机。即「主人不找本喵 → 23:00–23:30 之间睡」。
 */
function defaultSleepStartOn(day, def) {
  const sr = def.rules?.sleep || {}
  const { base } = wakeTimeOn(day, def)
  const hour = Number(sr.defaultStartHour ?? 23)
  const span = Number(sr.defaultStartSpanMin ?? 30)
  return base.getTime() - 24 * HOUR
    + hour * HOUR
    + hashRand(`sleep-default-${dayKey(base)}`) * span * MINUTE
}

/**
 * 某一觉的睡眠窗口（nightKey = 第二天醒来的日期）。
 *   - 有 sleepPlan（晚间最后一次干活结束 → 干完 + 5~30 分钟内入睡）就用计划里的 startAt
 *   - sleepPlan.startAt 为 null：计划为「过了一点不自动睡」，start = Infinity（永不进入睡眠）
 *   - 没有计划：默认 00:00–00:30 入睡
 */
function windowForWakeDate(day, def, state = null) {
  const { base, wake } = wakeTimeOn(day, def)
  const nightKey = dayKey(base)
  const plan = state?.sleepPlan && state.sleepPlan.nightKey === nightKey ? state.sleepPlan : null
  let start
  if (plan) {
    start = plan.startAt ? Date.parse(plan.startAt) : Infinity
  } else {
    start = defaultSleepStartOn(day, def)
  }
  return { start, wake, nightKey }
}

/**
 * now 所在这一觉的睡眠窗口：
 *   - 今天自然醒之前 → 昨晚这一觉（nightKey = 今天）
 *   - 今天自然醒之后（白天/晚上）→ 今晚这一觉（nightKey = 明天）
 */
export function sleepWindow(now = new Date(), def = null, state = null) {
  const d = def || readDefinition()
  const { wake } = wakeTimeOn(now, d)
  if (now.getTime() < wake) return windowForWakeDate(now, d, state)
  const next = new Date(now)
  next.setDate(next.getDate() + 1)
  return windowForWakeDate(next, d, state)
}

export function isSleeping(now = new Date(), def = null, state = null) {
  const { start, wake } = sleepWindow(now, def, state)
  const t = now.getTime()
  return t >= start && t < wake
}

// ── 状态读写 ─────────────────────────────────────────────────────────────────

export function stateFile(dataDir, userId) {
  return path.join(userDir(dataDir, userId), 'state.json')
}

function moodFile(dataDir, userId) {
  return path.join(userDir(dataDir, userId), 'mood.json')
}

function defaultState(def) {
  return {
    version: 1,
    mood: def.attributes.mood.default ?? 0,
    energy: def.attributes.energy.default ?? 80,
    affection: def.attributes.affection.default ?? 50,
    nightInterruptions: 0,
    lastWakeupAt: null,
    grumpyUntil: null,
    workAwake: false,
    napAt: null,
    sleepPlan: null,
    driftTrend: 0,
    driftTrendUntil: null,
    lastDriftAt: null,
    lastEnergyAt: null,
    lastInterruptAt: null,
    lastTalkAt: null,
    neglectCount: 0,
    events: [],
    lastHints: [],
    lastSet: null,
    updatedAt: null,
  }
}

function normalizeState(raw, def) {
  const base = defaultState(def)
  const s = { ...base, ...(raw || {}) }
  s.mood = clampAttr('mood', s.mood, def)
  s.energy = clampAttr('energy', s.energy, def)
  s.affection = clampAttr('affection', s.affection, def)
  s.nightInterruptions = Math.max(0, Number(s.nightInterruptions) || 0)
  s.workAwake = s.workAwake === true
  s.napAt = s.napAt || null
  s.sleepPlan = s.sleepPlan && typeof s.sleepPlan === 'object' && s.sleepPlan.nightKey ? s.sleepPlan : null
  s.driftTrend = s.driftTrend === 1 || s.driftTrend === -1 ? s.driftTrend : 0
  s.events = Array.isArray(s.events) ? s.events.slice(-20) : []
  s.lastHints = Array.isArray(s.lastHints) ? s.lastHints.slice(-8) : []
  return s
}

function migrateFromMood(dataDir, userId, def) {
  try {
    const old = JSON.parse(fs.readFileSync(moodFile(dataDir, userId), 'utf-8'))
    const s = defaultState(def)
    s.mood = clampAttr('mood', old.mood, def)
    s.lastWakeupAt = old.lastWakeupAt || null
    s.nightInterruptions = Math.max(0, Number(old.nightInterruptions) || 0)
    s.grumpyUntil = old.grumpyUntil || null
    s.driftTrend = old.driftTrend === 1 || old.driftTrend === -1 ? old.driftTrend : 0
    s.driftTrendUntil = old.driftTrendUntil || null
    s.lastDriftAt = old.updatedAt || null
    s.lastTalkAt = old.lastTalkAt || null
    s.lastEnergyAt = new Date().toISOString()
    s.events = []
    s.updatedAt = old.updatedAt || null
    return s
  } catch {
    return null
  }
}

export function readState(dataDir, userId, def = readDefinition()) {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(dataDir, userId), 'utf-8'))
    return normalizeState(raw, def)
  } catch {
    const migrated = migrateFromMood(dataDir, userId, def)
    if (migrated) {
      try { writeState(dataDir, userId, migrated) } catch {}
      return migrated
    }
    return defaultState(def)
  }
}

export function writeState(dataDir, userId, state) {
  ensureDir(userDir(dataDir, userId))
  const data = {
    ...state,
    mood: Number(Number(state.mood).toFixed(2)),
    energy: Number(Number(state.energy).toFixed(1)),
    affection: Number(Number(state.affection).toFixed(1)),
  }
  fs.writeFileSync(stateFile(dataDir, userId), JSON.stringify(data, null, 2), 'utf-8')
  return data
}

function randBetween(min, max) {
  const a = Number(min)
  const b = Number(max)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0
  const lo = Math.min(a, b)
  const hi = Math.max(a, b)
  return lo + Math.random() * (hi - lo)
}

// ── 时间结算（惰性） ─────────────────────────────────────────────────────────

function settleWakeup(state, now, def) {
  const { wake } = wakeTimeOn(now, def)
  if (now.getTime() < wake) return false
  const last = state.lastWakeupAt ? Date.parse(state.lastWakeupAt) : 0
  // wake 可能带小数毫秒，toISOString 存的是整数毫秒；给 1ms 容差避免同一天重复结算
  if (last && last >= wake - 1) return false

  const ws = def.rules?.wakeSettlement || {}
  const interruptions = Math.max(0, Number(state.nightInterruptions) || 0)
  let delta = randBetween(ws.gainMin ?? 0.8, ws.gainMax ?? 1.5)
  const naturalBad = Math.random() < (ws.badChance ?? 0.25)
  if (naturalBad) delta = randBetween(ws.badMin ?? -1.2, ws.badMax ?? -0.8)
  if (interruptions === 1) delta += randBetween(ws.interrupt1Min ?? -0.5, ws.interrupt1Max ?? -0.2)
  else if (interruptions >= 2) delta += randBetween(ws.interrupt2Min ?? -0.9, ws.interrupt2Max ?? -0.4)

  state.mood = clampAttr('mood', (Number(state.mood) || 0) + delta, def)
  state.energy = clampAttr('energy', def.rules?.energy?.sleepRestoresTo ?? 100, def)
  state.lastWakeupAt = new Date(wake).toISOString()
  state.lastEnergyAt = new Date(wake).toISOString()
  state.nightInterruptions = 0
  state.lastInterruptAt = null
  state.workAwake = false
  state.napAt = null
  state.sleepPlan = null
  state.grumpyUntil = (naturalBad || interruptions >= 2)
    ? new Date(now.getTime() + randBetween(ws.grumpyMinMin ?? 20, ws.grumpyMaxMin ?? 40) * MINUTE).toISOString()
    : null
  return true
}

function awakeHoursBetween(fromMs, toMs, def, state = null) {
  if (!(toMs > fromMs)) return 0
  let total = 0
  let t = fromMs
  let guard = 0
  while (t < toMs && guard < 24 * 30) {
    const next = Math.min(toMs, t + HOUR)
    const mid = t + (next - t) / 2
    if (!isSleeping(new Date(mid), def, state)) total += (next - t) / HOUR
    t = next
    guard += 1
  }
  return total
}

function settleEnergy(state, now, def) {
  const to = now.getTime()
  if (!state.lastEnergyAt) {
    state.lastEnergyAt = now.toISOString()
    return
  }
  const from = Date.parse(state.lastEnergyAt)
  if (!Number.isFinite(from) || to <= from) {
    state.lastEnergyAt = now.toISOString()
    return
  }
  const rate = Number(def.rules?.energy?.perHourAwake) || 4.5
  const awakeH = awakeHoursBetween(from, to, def, state)
  if (awakeH > 0) {
    state.energy = clampAttr('energy', (Number(state.energy) || 0) - awakeH * rate, def)
  }
  state.lastEnergyAt = now.toISOString()
}

function settleDrift(state, now, def) {
  const to = now.getTime()
  if (!state.lastDriftAt) {
    state.lastDriftAt = now.toISOString()
    return
  }
  let cursor = Date.parse(state.lastDriftAt)
  if (!Number.isFinite(cursor) || to <= cursor) {
    state.lastDriftAt = now.toISOString()
    return
  }
  const dr = def.rules?.moodDrift || {}
  let steps = Math.floor((to - cursor) / HOUR)
  if (steps <= 0) return
  steps = Math.min(steps, 24 * 7)

  let trend = state.driftTrend === 1 || state.driftTrend === -1 ? state.driftTrend : 0
  let until = Date.parse(state.driftTrendUntil || '')
  if (!trend) {
    trend = Math.random() < 0.5 ? -1 : 1
  }
  if (!Number.isFinite(until) || !until) {
    until = cursor + randBetween(dr.trendMinHours ?? 5, dr.trendMaxHours ?? 10) * HOUR
  }
  const hourMin = Number(dr.hourlyMin) || 0.08
  const hourMax = Number(dr.hourlyMax) || 0.18
  const floor = Number(dr.floor) || 1

  for (let i = 0; i < steps; i += 1) {
    cursor += HOUR
    if (cursor >= until) {
      trend = -trend
      until = cursor + randBetween(dr.trendMinHours ?? 5, dr.trendMaxHours ?? 10) * HOUR
    }
    const drift = trend * randBetween(hourMin, hourMax)
    const cur = Number(state.mood) || 0
    let next
    if (cur >= floor) {
      next = clampAttr('mood', cur + Math.min(drift, 0), def)
      next = Math.max(next, Math.min(floor, cur))
    } else if (cur <= -floor) {
      next = clampAttr('mood', cur + Math.max(drift, 0), def)
      next = Math.min(next, Math.max(-floor, cur))
    } else {
      next = Math.max(-floor, Math.min(floor, cur + drift))
    }
    state.mood = Number(next.toFixed(3))
  }
  state.driftTrend = trend
  state.driftTrendUntil = new Date(until).toISOString()
  state.lastDriftAt = new Date(to).toISOString()
}

function formatTime(iso) {
  try {
    const d = new Date(iso)
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    return `${hh}:${mm}`
  } catch {
    return ''
  }
}

function formatDelta(attr, value) {
  const n = Number(value)
  const sign = n >= 0 ? '+' : ''
  const text = Number.isInteger(n) ? String(n) : n.toFixed(1)
  return `${attr} ${sign}${text}`
}

function pushEvent(state, name, ev, now, note, def) {
  const limit = def.rules?.limits?.recentEvents ?? 3
  const effects = {}
  for (const attr of ['mood', 'energy', 'affection']) {
    if (ev[attr] !== undefined && ev[attr] !== null && Number(ev[attr]) !== 0) {
      effects[attr] = Number(ev[attr])
    }
  }
  const entry = {
    name,
    at: now.toISOString(),
    label: note || ev.memory || name,
    effects,
    reaction: ev.reaction || '',
  }
  state.events = [...(state.events || []), entry].slice(-limit)
  return entry
}

function applyEffects(state, name, ev, now, note, def) {
  for (const attr of ['mood', 'energy', 'affection']) {
    if (ev[attr] !== undefined && ev[attr] !== null) {
      state[attr] = clampAttr(attr, (Number(state[attr]) || 0) + Number(ev[attr]), def)
    }
  }
  return pushEvent(state, name, ev, now, note, def)
}

function settleInterrupt(state, now, isChat, def) {
  // 被叫起来干活期间是醒着状态，不算睡眠打断
  if (!isChat || state.workAwake || !isSleeping(now, def, state)) return false
  state.nightInterruptions = Math.max(0, Number(state.nightInterruptions) || 0) + 1
  state.lastInterruptAt = now.toISOString()
  const ev = def.events?.night_interrupt
  if (ev) applyEffects(state, 'night_interrupt', ev, now, null, def)
  return true
}

/**
 * 被冷落：上一次聊天距今超过 rules.neglect.afterHours 后，每次聊天结算时按间隔补扣
 * （每次间隔 repeatHours 一次，最多 maxStacks 次）；聊天后由 prepareState 重置计数。
 */
function settleNeglect(state, now, def) {
  const rule = def.rules?.neglect
  if (!rule || !rule.afterHours) return false
  const last = state.lastTalkAt ? Date.parse(state.lastTalkAt) : 0
  if (!last) return false
  const elapsed = now.getTime() - last
  if (elapsed < rule.afterHours * HOUR) return false
  const already = Math.max(0, Number(state.neglectCount) || 0)
  const max = Math.max(1, Number(rule.maxStacks) || 3)
  if (already >= max) return false
  const repeatH = Math.max(1, Number(rule.repeatHours) || rule.afterHours)
  const extra = Math.floor(Math.max(0, elapsed - rule.afterHours * HOUR) / (repeatH * HOUR))
  const times = Math.min(max - already, 1 + extra)
  const ev = {
    mood: Number(rule.mood) || 0,
    affection: Number(rule.affection) || 0,
    memory: rule.memory || '好久没和主人说话了',
    reaction: rule.reaction || '',
  }
  for (let i = 0; i < times; i += 1) {
    applyEffects(state, 'ignored', ev, now, null, def)
  }
  state.neglectCount = already + times
  return true
}

// ── 求值 ─────────────────────────────────────────────────────────────────────

function pickAffectionLevel(affection, def) {
  const levels = Array.isArray(def.affectionLevels) ? def.affectionLevels : []
  for (const lv of levels) {
    if (affection >= Number(lv.min)) return lv
  }
  return levels[levels.length - 1] || { label: '', hint: '' }
}

function pickMoodState(mood, def) {
  for (const s of def.states) {
    if (mood >= Number(s.min)) return s
  }
  return def.states[def.states.length - 1]
}

export function evaluateState(state, now = new Date(), def = null) {
  const d = def || readDefinition()
  const mood = Number(state.mood) || 0
  const energy = Number(state.energy) || 0
  const affection = Number(state.affection) || 0
  const moodState = pickMoodState(mood, d)

  const mods = []
  const pushMod = (id) => {
    const m = (d.modifiers || []).find(x => x.id === id)
    if (m) mods.push(m)
  }
  const inSleepWindow = isSleeping(now, d, state)
  const sleeping = inSleepWindow && !state.workAwake
  if (inSleepWindow && state.workAwake) pushMod('work_awake')
  if (sleeping) pushMod(state.napAt ? 'nap' : 'sleeping')
  if (sleeping && Number(state.nightInterruptions) > 0) pushMod('sleep_interrupted')
  if (state.grumpyUntil && Date.parse(state.grumpyUntil) > now.getTime()) pushMod('grumpy')
  const hour = now.getHours()
  const { base: todayBase, wake } = wakeTimeOn(now, d)
  const latestSleepH = Number(d.rules?.sleep?.latestSleepStartHour ?? 1)
  // 过了一点（latestSleepStartHour）还没睡、也不是被叫起来干活：只喊困，不切睡眠
  if (!sleeping && !state.workAwake
    && now.getTime() >= todayBase.getTime() + latestSleepH * HOUR
    && now.getTime() < wake) {
    pushMod('sleepy_late')
  }
  if (hour === 23 || (now.getTime() >= wake && hour < 9)) pushMod('drowsy')
  if (energy < 20) pushMod('exhausted')
  if (energy >= 80) pushMod('energized')
  mods.sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0))

  let special = ''
  let stateLabel = moodState.label
  if (mods.some(m => m.id === 'grumpy')) {
    special = '起床气'
    stateLabel = '没睡好，有点起床气'
  } else if (mods.some(m => m.id === 'work_awake')) {
    special = '醒着（被叫起来干活）'
    stateLabel = '醒着（被叫起来干活）'
  } else if (mods.some(m => m.id === 'sleep_interrupted')) {
    special = '睡眠被打断'
    stateLabel = '睡眠被打断'
  } else if (mods.some(m => m.id === 'nap')) {
    special = '回笼觉'
    stateLabel = '回笼觉'
  } else if (mods.some(m => m.id === 'sleepy_late')) {
    special = '困到不行但还醒着'
    stateLabel = '困到不行但还醒着'
  }

  return {
    moodState,
    modifiers: mods,
    primaryModifier: mods[0] || null,
    affectionLevel: pickAffectionLevel(affection, d),
    stateLabel,
    special,
  }
}

// ── 状态卡（每轮注入） ────────────────────────────────────────────────────────

function pickHints(def, prevHints = []) {
  const wheel = def.styleWheel || {}
  const cats = Object.keys(wheel).filter(k => Array.isArray(wheel[k]) && wheel[k].length)
  const picks = []
  const need = Number(def.rules?.limits?.wheelPicks) || 2
  const shuffled = [...cats].sort(() => Math.random() - 0.5)
  for (const cat of shuffled) {
    if (picks.length >= need) break
    const options = wheel[cat].filter(o => !prevHints.includes(o))
    if (!options.length) continue
    picks.push(options[Math.floor(Math.random() * options.length)])
  }
  return picks
}

function energyTag(view) {
  const m = view.modifiers.find(x => x.id === 'exhausted') || view.modifiers.find(x => x.id === 'energized')
  return m ? `（${m.label}）` : ''
}

export function buildStateCard(state, view, { isChat = true, hints = [], recentAssistant = [], def = null } = {}) {
  const d = def || readDefinition()
  const scope = isChat
    ? '只用于语气，不要向用户播报'
    : '定时任务同样要遵守，只用于语气，不要机械套用固定模板'
  const mood = Number(state.mood) || 0
  const moodText = `${view.moodState.label}（mood ${mood >= 0 ? '+' : ''}${mood.toFixed(1)}）`
  const energyText = `精力 ${Math.round(Number(state.energy) || 0)}/100${energyTag(view)}`
  const affText = `亲密度 ${Math.round(Number(state.affection) || 0)}/100（${view.affectionLevel?.label || ''}）`
  const lines = [
    `【内部状态｜${scope}】心情：${moodText}｜${energyText}｜${affText}`,
  ]
  const modLabels = view.modifiers.map(m => m.label)
  lines.push(`特殊：${modLabels.length ? modLabels.join('；') : '无'}`)

  const guidance = [view.moodState.guidance]
  if (view.primaryModifier?.guidance) guidance.push(view.primaryModifier.guidance)
  if (view.affectionLevel?.hint) guidance.push(`亲密度：${view.affectionLevel.hint}`)
  lines.push(`表现：${guidance.filter(Boolean).join('；')}`)

  // 睡眠时段协议：叫干活→切醒着；闲聊→照睡
  if (isChat && view.modifiers.some(m => m.id === 'sleeping' || m.id === 'nap')) {
    lines.push('睡眠时段处理：如果主人这轮是叫你干活（工作事务）→ 先调用 state 工具 event=wake_for_work 切为醒着，再正常干活，干完活调用 event=sleep_again 回到回笼觉；如果只是闲聊/玩耍 → 按睡眠状态直接哈气拒绝，不要切醒着。')
  }
  if (isChat && view.modifiers.some(m => m.id === 'work_awake')) {
    lines.push('醒着（干活）状态：主人把你叫起来干活了，正常干活；这轮活干完、没有后续任务时调用 state 工具 event=sleep_again 回到回笼觉。')
  }

  const events = Array.isArray(state.events) ? state.events.slice().reverse().slice(0, 3) : []
  if (events.length) {
    const evText = events.map(e => {
      const eff = Object.entries(e.effects || {})
        .map(([k, v]) => formatDelta(k, v))
        .join('，')
      return `${formatTime(e.at)} ${e.label}${eff ? `（${eff}）` : ''}`
    }).join('；')
    lines.push(`最近事件：${evText}`)
    const latestReaction = events[0]?.reaction
    if (latestReaction) lines.push(`事件反应：${latestReaction}`)
  } else {
    lines.push('最近事件：无')
  }

  if (state.lastJudge) {
    const delta = Number(state.lastJudge.delta) || 0
    const reason = String(state.lastJudge.reason || '').replace(/[\r\n]+/g, ' ').trim()
    lines.push(`最近判定：${formatTime(state.lastJudge.at)} 互动（mood ${delta >= 0 ? '+' : ''}${delta.toFixed(1)}）：${reason}`)
  }

  if (hints.length) {
    lines.push(`表达提示：${hints.join('；')}（仅作方向，用你自己的话，不要照抄字面）`)
  }
  const openings = (recentAssistant || [])
    .map(t => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 10))
    .filter(Boolean)
  if (openings.length) {
    lines.push(`避免重复：最近用过的开头「${openings.join('」「')}」，换种开场`)
  }
  const gg = Array.isArray(d.globalGuidance) ? d.globalGuidance : []
  if (gg.length) lines.push(`通用规则：${gg.join('；')}`)
  return lines.join('\n') + '\n'
}

// ── 每轮入口 ─────────────────────────────────────────────────────────────────

export function prepareState(dataDir, userId, { isChat = true, now = new Date(), recentAssistant = [] } = {}) {
  const def = readDefinition()
  const state = readState(dataDir, userId, def)
  if (isChat) {
    settleWakeup(state, now, def)
    settleEnergy(state, now, def)
    settleDrift(state, now, def)
    settleNeglect(state, now, def)
    settleInterrupt(state, now, true, def)
    state.lastTalkAt = now.toISOString()
    state.neglectCount = 0
    const hints = pickHints(def, state.lastHints)
    state.lastHints = hints
    state.updatedAt = now.toISOString()
    writeState(dataDir, userId, state)
    const view = evaluateState(state, now, def)
    return {
      state,
      view,
      hints,
      line: buildStateCard(state, view, { isChat: true, hints, recentAssistant, def }),
    }
  }
  // cron：只读，不改状态
  const hints = pickHints(def, state.lastHints)
  const view = evaluateState(state, now, def)
  return {
    state,
    view,
    hints,
    line: buildStateCard(state, view, { isChat: false, hints, recentAssistant, def }),
  }
}

/** 应用聊天回合的模型心情判定，不作为显式 state 事件记录。 */
export function applyMoodDelta(dataDir, userId, delta, reason = '', { now = new Date() } = {}) {
  const def = readDefinition()
  const state = readState(dataDir, userId, def)
  settleWakeup(state, now, def)
  settleEnergy(state, now, def)
  settleDrift(state, now, def)
  const amount = Number(delta)
  if (!Number.isFinite(amount)) throw new Error('心情变化值无效')
  state.mood = clampAttr('mood', (Number(state.mood) || 0) + amount, def)
  state.lastJudge = {
    delta: Number(amount.toFixed(2)),
    reason: String(reason || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80),
    at: now.toISOString(),
  }
  state.updatedAt = now.toISOString()
  const saved = writeState(dataDir, userId, state)
  return { state: saved, view: evaluateState(saved, now, def) }
}

// ── 自设置接口（state 工具用） ───────────────────────────────────────────────

function summarizeAfter(state, view) {
  const mood = Number(state.mood) || 0
  return `心情 ${view.moodState.label}（${mood >= 0 ? '+' : ''}${mood.toFixed(1)}）｜精力 ${Math.round(state.energy)}/100｜亲密度 ${Math.round(state.affection)}/100（${view.affectionLevel?.label || ''}）`
}

/**
 * 睡眠时段被叫起来干活：撤销本轮的夜间打断（属"叫醒干活"不算被打扰），切到醒着。
 * 只撤销最近 10 分钟内自己刚加上的那一条 night_interrupt。
 */
function revertRecentInterrupt(state, now, def) {
  const events = state.events || []
  const last = events[events.length - 1]
  if (last && last.name === 'night_interrupt') {
    const at = Date.parse(last.at || '')
    if (Number.isFinite(at) && now.getTime() - at <= 10 * MINUTE) {
      for (const [attr, delta] of Object.entries(last.effects || {})) {
        if (['mood', 'energy', 'affection'].includes(attr)) {
          state[attr] = clampAttr(attr, (Number(state[attr]) || 0) - Number(delta), def)
        }
      }
      state.events = events.slice(0, -1)
    }
  }
  state.nightInterruptions = 0
  state.lastInterruptAt = null
}

export function stateEvent(dataDir, userId, name, { note = '', now = new Date() } = {}) {
  const def = readDefinition()
  const ev = def.events?.[name]
  if (!ev) {
    const names = Object.keys(def.events || {})
    throw new Error(`未知事件 "${name}"。可用事件：${names.join(', ')}`)
  }
  const state = readState(dataDir, userId, def)
  settleWakeup(state, now, def)
  settleEnergy(state, now, def)
  settleDrift(state, now, def)

  if (name === 'wake_for_work' && isSleeping(now, def, state)) {
    revertRecentInterrupt(state, now, def)
    state.workAwake = true
    state.napAt = null
  } else if (name === 'sleep_again') {
    if (isSleeping(now, def, state) && state.workAwake) {
      state.workAwake = false
      const { base, wake } = wakeTimeOn(now, def)
      const napWindowH = Number(def.rules?.sleep?.napBeforeWakeHours) || 3
      const nearWake = wake - now.getTime() <= napWindowH * HOUR
      const latestH = Number(def.rules?.sleep?.latestSleepStartHour ?? 1)
      if (nearWake) {
        // 起床前（离自然醒 ≤ napBeforeWakeHours 小时）回去睡 → 回笼觉
        state.napAt = now.toISOString()
      } else if (now.getTime() >= base.getTime() + latestH * HOUR) {
        // 过了一点还醒着：不直接切回睡眠，今晚就醒着喊困
        state.napAt = null
        state.sleepPlan = { nightKey: dayKey(base), startAt: null, source: 'late', at: now.toISOString() }
      } else {
        state.napAt = null
      }
    } else if (!isSleeping(now, def, state)) {
      state.workAwake = false
      state.napAt = null
    }
  }

  applyEffects(state, name, ev, now, note || null, def)
  state.updatedAt = now.toISOString()
  writeState(dataDir, userId, state)
  const view = evaluateState(state, now, def)
  const eff = Object.entries(ev)
    .filter(([k]) => ['mood', 'energy', 'affection'].includes(k))
    .map(([k, v]) => formatDelta(k, v))
    .join('，')
  const reaction = ev.reaction ? `；反应：${ev.reaction}` : ''
  const text = `已触发事件 ${name}${eff ? `（${eff}）` : ''} → ${summarizeAfter(state, view)}${reaction}`
  return { ok: true, text, state, view }
}

export function stateSet(dataDir, userId, attr, value, { reason = '', now = new Date() } = {}) {
  const def = readDefinition()
  if (!['mood', 'energy', 'affection'].includes(attr)) throw new Error('attr 只能是 mood / energy / affection')
  const raw = Number(value)
  if (!Number.isFinite(raw)) throw new Error('value 必须是数字')
  const state = readState(dataDir, userId, def)
  settleWakeup(state, now, def)
  settleEnergy(state, now, def)
  settleDrift(state, now, def)
  const next = clampAttr(attr, raw, def)
  state[attr] = next
  state.lastSet = { attr, value: next, reason: String(reason || '').slice(0, 200), at: now.toISOString() }
  state.updatedAt = now.toISOString()
  writeState(dataDir, userId, state)
  const view = evaluateState(state, now, def)
  const text = `已设置 ${attr}=${next}${reason ? `（原因：${reason}）` : ''} → ${summarizeAfter(state, view)}`
  return { ok: true, text, state, view }
}

/**
 * 「过了 00:00 还在真干活」结束时，安排今晚顺延的入睡时间。
 *   - 只在 00:00–01:00 之间生效（workPlanFromHour ~ latestSleepStartHour）；
 *     12 点前干完活不改变入睡时间（照旧 00:00–00:30 默认睡）
 *   - 入睡点 = 结束时刻 + 睡眠预备时间（按精力/困意缩短，5~30 分钟，floor = workWindDownMinMin）
 *   - 算出来超过 01:00 → 今晚不自动切睡眠（startAt: null，只喊困）
 */
export function markWorkEnded(dataDir, userId, { now = new Date() } = {}) {
  const def = readDefinition()
  const state = readState(dataDir, userId, def)
  if (state.workAwake) return { updated: false, reason: 'work_awake' }

  const sr = def.rules?.sleep || {}
  const fromHour = Number(sr.workPlanFromHour ?? 0)
  const latestH = Number(sr.latestSleepStartHour ?? 1)
  const hour = now.getHours() + now.getMinutes() / 60
  const eligible = hour >= fromHour && hour < latestH
  if (!eligible) return { updated: false, reason: 'not_late' }

  // 目标 nightKey（第二天醒来的日期）；默认 fromHour=0 时就是今天
  const base = dayStart(now)
  if (hour >= 12) base.setDate(base.getDate() + 1)
  const nightKey = dayKey(base)
  const limit = base.getTime() + latestH * HOUR

  const minMin = Math.max(1, Number(sr.workWindDownMinMin ?? 5))
  const maxMin = Math.max(minMin, Number(sr.workWindDownMaxMin ?? 30))
  // 越困（精力越低）睡眠预备时间越短，但不短于最小值
  const energy = Math.max(0, Math.min(100, Number(state.energy) || 0))
  const effMax = minMin + (maxMin - minMin) * (energy / 100)
  const delayMin = minMin + Math.random() * Math.max(0, effMax - minMin)
  const startAt = now.getTime() + delayMin * MINUTE
  state.sleepPlan = {
    nightKey,
    startAt: startAt <= limit ? new Date(startAt).toISOString() : null,
    source: 'work',
    at: now.toISOString(),
  }
  state.updatedAt = now.toISOString()
  writeState(dataDir, userId, state)
  return { updated: true, nightKey, startAt: state.sleepPlan.startAt, delayMin }
}

export function stateStatus(dataDir, userId, { now = new Date() } = {}) {
  const def = readDefinition()
  const state = readState(dataDir, userId, def)
  const view = evaluateState(state, now, def)
  const card = buildStateCard(state, view, { isChat: true, hints: [], def })
  return { ok: true, text: card, state, view }
}

export function reloadStateDefinition() {
  defCache.clear()
  const def = readDefinition()
  if (def === FALLBACK_DEFINITION) {
    return { ok: false, text: '状态机定义读取失败（文件缺失或格式错误），当前使用内置兜底定义', def }
  }
  return {
    ok: true,
    text: `状态机定义已重新加载：v${def.version}，${def.states.length} 个状态，${Object.keys(def.events).length} 个事件`,
    def,
  }
}

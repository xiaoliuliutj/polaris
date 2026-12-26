/**
 * 支付通知 / 银行短信自动记账 + 账本读写（对齐 Jarvis core/notify-ledger.mjs）。
 *
 * 数据落在 LedgerStore（data/users/<uid>/app/ledger.json，与 /api/v1/ledger 账本页同一份数据）。
 * 流程：解析金额/方向/商户/渠道 → 跨来源去重合并（同一笔钱可能同时有微信支付通知、银行短信、
 * 银行 App 通知）→ 按用途分类（不按金额）→ 写入账本。
 *
 * 规则（主人 2026-12-19 确认）：
 *   - 支出是否提醒看用途，不看金额：外卖/买菜/日用品/普通网购 → 只记账不提醒；
 *     出行差旅（火车票、机票、酒店、打车、加油、门票…）→ 记账 + 告诉主人；
 *     收入/退款 → 只记账。
 *   - 去重：金额一致 + 时间差 ≤5 分钟 + 渠道兼容（银行短信写「财付通/微信支付」↔ 微信支付通知）。
 *   - 同来源重复推送：按内容指纹 2 分钟内去重。
 *
 * 月份口径统一走 LedgerStore.monthKey（配置时区 scheduler.timezone），与账本页一致。
 */
import crypto from 'node:crypto'
import { zonedParts, parseLocalDateTime } from './tz.mjs'

const DEDUPE_WINDOW_MS = 5 * 60 * 1000
const EVENT_DEDUPE_WINDOW_MS = 2 * 60 * 1000
const RECENT_EVENTS_KEEP_MS = 24 * 3600 * 1000
const RECENT_EVENTS_MAX = 300
const SOURCE_TEXT_MAX = 500

// ── 解析 ────────────────────────────────────────────────────────────────────

function parseMoney(text) {
  const patterns = [
    /人民币\s*(-?\d+(?:\.\d{1,2})?)/,
    /[¥￥]\s*(-?\d+(?:\.\d{1,2})?)/,
    /(-?\d+(?:\.\d{1,2})?)\s*元/,
  ]
  for (const re of patterns) {
    const m = text.match(re)
    if (!m) continue
    const raw = Number(m[1])
    if (Number.isFinite(raw) && raw !== 0) {
      return { amount: Math.round(Math.abs(raw) * 100) / 100, negative: raw < 0 }
    }
  }
  return null
}

function detectDirection(text, money) {
  if (money.negative) return 'expense'
  if (/向您/.test(text)) return 'income'
  const income = /退款|退货|退回|收款|到账|入账|收入|返现|收到/.test(text)
  const expense = /支出|消费|扣款|已支付|支付成功|付款成功|付款|支付|转账给|还款/.test(text)
  if (income && !expense) return 'income'
  if (expense && !income) return 'expense'
  if (income && expense) return /收款|到账|退款|退货|退回/.test(text) ? 'income' : 'expense'
  return null
}

function cleanMerchant(s) {
  let v = String(s || '').replace(/^[：:，,\s]+|[\s，。,]+$/g, '')
  v = v.replace(/^（特约）|^\(特约\)/g, '')
  if (!v || /尾号|账户|您|余额/.test(v)) return ''
  return v.slice(0, 30)
}

function extractMerchant(text) {
  let m = text.match(/向(.{1,24}?)完成(?:微信支付|财付通|支付宝|云闪付|银联|快捷支付|消费|退货|转账|交易)?/)
  if (m) { const v = cleanMerchant(m[1]); if (v) return v }
  m = text.match(/(?:^|】|\n|\s)([^】\n\s]{1,24}?)于\d{1,2}月\d{1,2}日/)
  if (m) { const v = cleanMerchant(m[1]); if (v) return v }
  m = text.match(/(?:向|给)(.{1,20}?)(?:付款|支付|转账)/)
  if (m) { const v = cleanMerchant(m[1]); if (v) return v }
  m = text.match(/在(.{1,20}?)(?:消费|支付)/)
  if (m) { const v = cleanMerchant(m[1]); if (v) return v }
  return ''
}

function detectChannel(text, app) {
  if (/财付通|微信支付/.test(text) || app === '微信' || app === '微信支付') return { channel: 'wechat', label: '微信支付' }
  if (/支付宝/.test(text) || app === '支付宝') return { channel: 'alipay', label: '支付宝' }
  if (/云闪付|银联/.test(text) || app === '云闪付') return { channel: 'unionpay', label: '云闪付' }
  if (/银行|尾号|掌银|账户/.test(text) || /银行/.test(app || '')) {
    return { channel: 'bank', label: app && app !== '短信' ? app : '银行卡' }
  }
  return { channel: 'other', label: app || '其他' }
}

function familiesOf(text, channel) {
  const fams = []
  if (channel === 'wechat') fams.push('wechat')
  if (channel === 'alipay') fams.push('alipay')
  if (channel === 'unionpay') fams.push('unionpay')
  if (/财付通|微信/.test(text) && !fams.includes('wechat')) fams.push('wechat')
  if (/支付宝/.test(text) && !fams.includes('alipay')) fams.push('alipay')
  if (!fams.length) fams.push('bank')
  return fams
}

// ── 分类（按用途，不看金额） ──────────────────────────────────────────────────

const CATEGORY_RULES = [
  { category: '交通出行', detail: '票务', notify: true, re: /中铁|12306|铁路|火车|高铁|动车|车票|机票|航空|航班|东航|国航|南航|海航|春秋航空|吉祥航空|厦航|深航/ },
  { category: '交通出行', detail: '住宿', notify: true, re: /酒店|宾馆|民宿|旅馆|客栈|青旅|携程|同程|飞猪|去哪儿|智行|华住|汉庭|全季|如家|亚朵/ },
  { category: '交通出行', detail: '打车', notify: true, re: /滴滴|高德打车|高德信息技术|出租车|曹操出行|T3出行|首汽约车|顺风车|享道|花小猪/ },
  { category: '交通出行', detail: '自驾', notify: true, re: /加油|中石化|中石油|中国石化|中国石油|高速|ETC|停车|充电桩|特来电|星星充电/ },
  { category: '交通出行', detail: '门票/旅游', notify: true, re: /景区|门票|景点|旅游|博物馆|乐园|迪士尼|环球影城/ },
  { category: '交通出行', detail: '公共交通', notify: false, re: /地铁|公交|一卡通|交通联合|共享单车|哈啰单车|青桔|摩拜/ },
  { category: '餐饮', detail: '外卖/餐饮', notify: false, re: /外卖|美团|饿了么|餐饮|餐厅|饭店|食堂|肯德基|麦当劳|汉堡|咖啡|星巴克|瑞幸|奶茶|蜜雪|喜茶|霸王茶姬|烧烤|火锅|小吃|面馆|快餐|烘焙|蛋糕|便利店|水果|生鲜|买菜|叮咚|盒马|麻辣烫|米线|螺蛳粉|麻辣香锅|冒菜|黄焖鸡|沙县|拉面|饺子|包子|煎饼|炸鸡|烤串|串串|卤味|凉皮|肉夹馍|盖饭|大排档|酸菜鱼|烤鱼|日料|寿司|披萨|意面|牛排/ },
  { category: '购物', detail: '购物', notify: false, re: /京东|淘宝|天猫|拼多多|唯品会|抖音|得物|苏宁|超市|百货|沃尔玛|永辉|山姆|宜家|名创优品/ },
  { category: '娱乐', detail: '娱乐', notify: false, re: /电影|影城|影院|KTV|游戏|Steam|会员|爱奇艺|腾讯视频|优酷|网易云|QQ音乐|演出|大麦|猫眼|剧本杀/ },
  { category: '医疗', detail: '医疗', notify: false, re: /医院|药店|药房|大药房|挂号|体检|诊所|医药/ },
  { category: '学习', detail: '学习', notify: false, re: /书店|图书|课程|学费|培训|考试|报名费|知网/ },
  { category: '人情', detail: '转账/红包', notify: false, re: /红包|转账|礼金|份子/ },
]

export function classifyExpense(merchant, text) {
  const hay = `${merchant || ''} ${text || ''}`
  for (const rule of CATEGORY_RULES) {
    if (rule.re.test(hay)) return { category: rule.category, detail: rule.detail, notify: rule.notify }
  }
  return { category: '其他', detail: '', notify: false }
}

// ── 解析入口 ──────────────────────────────────────────────────────────────────

export function parseTransaction(event) {
  const title = String(event?.title || '').trim()
  const body = String(event?.text || '').trim()
  const text = [title, body].filter(Boolean).join(' ').trim()
  if (!text) return null
  if (/验证码|校验码/.test(text)) return null
  // 账单提醒 / 待还通知不是实际花销（例：京东白条「本期账单待还760.03元，自动扣款日12月23日」），不入账
  if (/(待还|应还|需还|本期账单|账单金额|最低还款)/.test(text)
    && /(自动扣款日|还款日|账单|分期|白条|花呗|信用卡|年化费率)/.test(text)) return null
  if (!/(支付|付款|收款|到账|消费|交易|扣款|转账|入账|退款|退货|支出)/.test(text)) return null
  const money = parseMoney(text)
  if (!money) return null
  const direction = detectDirection(text, money)
  if (!direction) return null
  const merchant = extractMerchant(text)
  const { channel, label } = detectChannel(text, event?.app || '')
  const families = familiesOf(text, channel)
  return { amount: money.amount, direction, merchant, channel, channelLabel: label, families, text }
}

// ── 入账（去重合并） ───────────────────────────────────────────────────────────

function fingerprint(event) {
  const raw = `${event.app || ''}|${event.kind || ''}|${event.title || ''}|${event.text || ''}`
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)
}

function specificFamilies(fams) {
  return (fams || []).filter((f) => f && f !== 'bank')
}

function channelsCompatible(a, b) {
  const aS = specificFamilies(a)
  const bS = specificFamilies(b)
  if (!aS.length || !bS.length) return true
  return aS.some((f) => bS.includes(f))
}

function makeSource(event, fp) {
  return {
    eventId: String(event.id || ''),
    kind: String(event.kind || ''),
    app: String(event.app || ''),
    title: String(event.title || '').slice(0, 120),
    text: String(event.text || '').slice(0, SOURCE_TEXT_MAX),
    at: Number(event.at) || Date.now(),
    fp,
  }
}

function buildNotifyText(entry, tz = 'Asia/Shanghai') {
  const label = entry.merchant || entry.channelLabel || '消费'
  const p = zonedParts(new Date(entry.time), tz)
  const hh = String(p.hour).padStart(2, '0')
  const mm = String(p.minute).padStart(2, '0')
  const dir = entry.direction === 'income' ? '收入' : '支出'
  return `🧾 已记一笔「${entry.detail || entry.category}」${dir}：${label} ¥${Number(entry.amount).toFixed(2)}（${hh}:${mm}）`
}

/** 本月支出超过预算且这个月还没提醒过 → 写 alertedMonth 并返回提醒文案；否则返回空串 */
function maybeBudgetAlert(store, ledger, now = new Date()) {
  const budget = ledger.budget || (ledger.budget = { monthly: 0, alertedMonth: '' })
  const monthly = Number(budget.monthly) || 0
  if (monthly <= 0) return ''
  const mk = store.monthKey(now)
  if (budget.alertedMonth === mk) return ''
  const spent = store.summarize(ledger.entries, { month: mk }).expense
  if (spent <= monthly) return ''
  budget.alertedMonth = mk
  return `💸 本月预算超了：预算 ¥${monthly.toFixed(2)}，已花 ¥${spent.toFixed(2)}（超 ¥${(spent - monthly).toFixed(2)}）`
}

/**
 * 处理一条支付相关 device_event。
 * 返回 { action: 'ignored'|'duplicate'|'recorded'|'merged', entry?, notifyText?, budgetText? }
 */
export function ingestLedgerEvent(store, userId, event) {
  try {
    if (!userId || !event) return { action: 'ignored' }
    if (event.kind !== 'sms_received' && event.kind !== 'payment_notification') return { action: 'ignored' }
    const tx = parseTransaction(event)
    if (!tx) return { action: 'ignored' }

    const nowMs = Number(event.at) || Date.now()
    const fp = fingerprint(event)
    const ledger = store.read(userId)
    const tz = store.timezone

    // 1) 同来源重复推送（2 分钟内同指纹）
    const recent = (ledger.recentEvents || []).filter((e) => nowMs - e.at < RECENT_EVENTS_KEEP_MS)
    if (recent.some((e) => e.fp === fp && Math.abs(e.at - nowMs) <= EVENT_DEDUPE_WINDOW_MS)) {
      return { action: 'duplicate' }
    }
    recent.push({ fp, at: nowMs })
    ledger.recentEvents = recent.slice(-RECENT_EVENTS_MAX)

    // 2) 跨来源合并：金额一致 + 方向一致 + 5 分钟内 + 渠道兼容
    const match = ledger.entries.find((e) => (
      e.direction === tx.direction
      && Math.abs(Number(e.amount) - tx.amount) < 0.005
      && Math.abs(Date.parse(e.time) - nowMs) <= DEDUPE_WINDOW_MS
      && channelsCompatible(e.families, tx.families)
    ))

    if (match) {
      if (!Array.isArray(match.sources)) match.sources = []
      if (!match.sources.some((s) => s.fp === fp)) match.sources.push(makeSource(event, fp))
      if (tx.merchant && !match.merchant) match.merchant = tx.merchant
      if (!Array.isArray(match.families)) match.families = [...(tx.families || [])]
      for (const fam of tx.families || []) {
        if (!match.families.includes(fam)) match.families.push(fam)
      }
      if (!match.channelLabel && tx.channelLabel) match.channelLabel = tx.channelLabel
      // 合起来重新分类（可能从「其他」升级成「交通出行」）
      const combined = `${match.sources.map((s) => `${s.title} ${s.text}`).join(' ')} ${match.merchant || ''}`
      const cls = classifyExpense(match.merchant, combined)
      match.category = cls.category
      match.detail = cls.detail
      match.notify = cls.notify && match.direction === 'expense'
      match.updatedAt = new Date().toISOString()
      let notifyText = ''
      if (match.notify && !match.notifySent) {
        match.notifySent = true
        notifyText = buildNotifyText(match, tz)
      }
      store.write(userId, ledger)
      return { action: 'merged', entry: match, notifyText }
    }

    // 3) 新入账
    const cls = classifyExpense(tx.merchant, tx.text)
    const nowIso = new Date(nowMs).toISOString()
    const notify = cls.notify && tx.direction === 'expense'
    const entry = {
      id: `led_${crypto.randomUUID().slice(0, 8)}`,
      time: nowIso,
      amount: tx.amount,
      direction: tx.direction,
      merchant: tx.merchant || '',
      channel: tx.channel,
      channelLabel: tx.channelLabel,
      families: tx.families,
      category: cls.category,
      detail: cls.detail,
      notify,
      notifySent: notify,
      sources: [makeSource(event, fp)],
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    ledger.entries.push(entry)
    const budgetText = maybeBudgetAlert(store, ledger, new Date(nowMs))
    store.write(userId, ledger)
    return { action: 'recorded', entry, notifyText: notify ? buildNotifyText(entry, tz) : '', budgetText }
  } catch (err) {
    return { action: 'error', error: err?.message || String(err) }
  }
}

// ── 手动补录 / 修改 / 删除 / 查询 ────────────────────────────────────────────

function parseEntryTime(store, value) {
  if (value === undefined || value === null || String(value).trim() === '') return new Date()
  const t = parseLocalDateTime(String(value).trim(), store.timezone)
  if (Number.isNaN(t.getTime())) throw new Error('时间格式无法解析（用 YYYY-MM-DD HH:mm 或 ISO 8601）')
  return t
}

export function addManualEntry(store, userId, input = {}) {
  const amount = Math.round(Math.abs(Number(input.amount)) * 100) / 100
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('金额要大于 0')
  const direction = input.direction === 'income' ? 'income' : 'expense'
  const merchant = String(input.merchant || '').trim().slice(0, 30)
  const note = String(input.note || '').trim().slice(0, 200)
  const when = parseEntryTime(store, input.time)
  const cls = input.category
    ? { category: String(input.category).trim() || '其他', detail: String(input.detail || '').trim() }
    : classifyExpense(merchant, note)
  const ledger = store.read(userId)
  const nowIso = new Date().toISOString()
  const entry = {
    id: `led_${crypto.randomUUID().slice(0, 8)}`,
    time: when.toISOString(),
    amount,
    direction,
    merchant,
    channel: 'manual',
    channelLabel: '手动',
    families: ['manual'],
    category: cls.category || '其他',
    detail: cls.detail || '',
    notify: false,
    notifySent: false,
    sources: [{ eventId: '', kind: 'manual', app: '手动', title: '手动记账', text: note || merchant, at: Date.now(), fp: '' }],
    createdAt: nowIso,
    updatedAt: nowIso,
  }
  if (note) entry.note = note
  ledger.entries.push(entry)
  const budgetText = maybeBudgetAlert(store, ledger)
  store.write(userId, ledger)
  return { entry, budgetText }
}

export function updateLedgerEntry(store, userId, id, patch = {}) {
  const ledger = store.read(userId)
  const entry = ledger.entries.find((e) => e.id === id)
  if (!entry) throw new Error(`找不到账目 ${id}`)
  if (patch.amount !== undefined) {
    const a = Number(patch.amount)
    if (!Number.isFinite(a) || a <= 0) throw new Error('金额要大于 0')
    entry.amount = Math.round(a * 100) / 100
  }
  if (patch.direction !== undefined) {
    if (patch.direction !== 'expense' && patch.direction !== 'income') throw new Error('方向只能是 expense 或 income')
    entry.direction = patch.direction
  }
  if (patch.merchant !== undefined) entry.merchant = String(patch.merchant || '').trim().slice(0, 30)
  if (patch.time !== undefined) entry.time = parseEntryTime(store, patch.time).toISOString()
  if (patch.note !== undefined) {
    const note = String(patch.note || '').trim().slice(0, 200)
    if (note) entry.note = note
    else delete entry.note
  }
  if (patch.category !== undefined || patch.detail !== undefined) {
    entry.category = String(patch.category ?? entry.category ?? '其他').trim() || '其他'
    entry.detail = String(patch.detail ?? entry.detail ?? '').trim()
    entry.notify = false
    entry.notifySent = false
  }
  entry.updatedAt = new Date().toISOString()
  const budgetText = maybeBudgetAlert(store, ledger)
  store.write(userId, ledger)
  return { entry, budgetText }
}

export function deleteLedgerEntry(store, userId, id) {
  const ledger = store.read(userId)
  const idx = ledger.entries.findIndex((e) => e.id === id)
  if (idx < 0) throw new Error(`找不到账目 ${id}`)
  const [entry] = ledger.entries.splice(idx, 1)
  store.write(userId, ledger)
  return entry
}

export function listLedgerEntries(store, userId, { month = '', category = '', keyword = '', direction = '', limit = 30 } = {}) {
  const ledger = store.read(userId)
  const kw = String(keyword || '').trim().toLowerCase()
  const list = ledger.entries.filter((e) => {
    if (month && month !== 'all' && store.monthKey(e.time) !== month) return false
    if (category && (e.category || '其他') !== category) return false
    if (direction && e.direction !== direction) return false
    if (kw) {
      const hay = `${e.merchant || ''} ${e.category || ''} ${e.detail || ''} ${e.channelLabel || ''} ${e.note || ''}`.toLowerCase()
      if (!hay.includes(kw)) return false
    }
    return true
  })
  list.sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
  return list.slice(0, Math.max(1, Math.min(200, Number(limit) || 30)))
}

export function setMonthlyBudget(store, userId, monthly) {
  const value = Math.round(Number(monthly) * 100) / 100
  if (!Number.isFinite(value) || value < 0) throw new Error('预算金额不能为负数')
  const ledger = store.read(userId)
  ledger.budget = { monthly: value > 0 ? value : 0, alertedMonth: '' }
  store.write(userId, ledger)
  return ledger.budget
}

export function getBudgetStatus(store, userId, month = store.monthKey(new Date())) {
  return store.budgetStatus(store.read(userId), month)
}

// ── 文本格式化（工具 / 月报共用） ────────────────────────────────────────────

/** 这笔钱的来源标签（支付通知 App / 银行短信 / 手动），对账用。 */
export function entrySourceLabels(entry) {
  const labels = []
  for (const s of entry?.sources || []) {
    let label = ''
    if (s.kind === 'sms_received') label = '银行短信'
    else if (s.kind === 'payment_notification') label = s.app || '支付通知'
    else if (s.kind === 'manual') label = '手动'
    else label = s.app || s.kind || ''
    if (label && !labels.includes(label)) labels.push(label)
  }
  if (!labels.length && entry?.channelLabel) labels.push(entry.channelLabel)
  return labels
}

export function formatEntryLine(e, tz = 'Asia/Shanghai') {
  const d = new Date(e.time)
  const p = zonedParts(d, tz)
  const md = `${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`
  const dir = e.direction === 'income' ? '收入' : '支出'
  const cat = [e.category || '其他', e.detail].filter(Boolean).join('/')
  const label = e.merchant || e.channelLabel || '—'
  const note = e.note ? `（${e.note}）` : ''
  const sources = entrySourceLabels(e)
  const srcText = sources.length ? ` · 来源:${sources.join('+')}` : ''
  return `[${e.id}] ${md} ${dir} ¥${Number(e.amount).toFixed(2)} · ${cat} · ${label}${note}${srcText}`
}

export function formatSummaryText(summary, { month = '', budget = null } = {}) {
  const title = month && month !== 'all' ? `${month} 账本` : '全部账本'
  const lines = []
  lines.push(`📒 ${title}`)
  lines.push(`共 ${summary.count} 笔｜支出 ¥${summary.expense.toFixed(2)}｜收入 ¥${summary.income.toFixed(2)}`)
  if (budget && budget.monthly > 0) {
    if (budget.exceeded) {
      lines.push(`预算 ¥${budget.monthly.toFixed(2)}（已用 ${budget.percent}%）｜⚠️ 已超支 ¥${(budget.spent - budget.monthly).toFixed(2)}`)
    } else {
      lines.push(`预算 ¥${budget.monthly.toFixed(2)}（已用 ${budget.percent}%）｜剩余 ¥${(budget.monthly - budget.spent).toFixed(2)}`)
    }
  }
  const cats = Object.entries(summary.byCategory).sort((a, b) => b[1].total - a[1].total)
  for (const [cat, v] of cats) {
    const detail = Object.keys(v.details || {}).length
      ? `：${Object.entries(v.details).map(([k, val]) => `${k} ¥${val.toFixed(2)}`).join('、')}`
      : ''
    lines.push(`- ${cat} ¥${v.total.toFixed(2)}（${v.count} 笔）${detail}`)
  }
  return lines.join('\n')
}

/** 上月月份（YYYY-MM），按 LedgerStore 的时区 */
export function previousMonthKey(store, now = new Date()) {
  const p = zonedParts(now, store.timezone)
  let y = p.year
  let m = p.month - 1
  if (m < 1) { m = 12; y -= 1 }
  return `${y}-${String(m).padStart(2, '0')}`
}

/** 月报正文：上月没有账目返回 null */
export function buildMonthlyBrief(store, userId, month) {
  const ledger = store.read(userId)
  const summary = store.summarize(ledger.entries, { month })
  if (!summary.count) return null
  const budget = store.budgetStatus(ledger, month)
  const text = `📊 ${month} 月报\n${formatSummaryText(summary, { month, budget })}`
  return { month, summary, budget, text }
}

/**
 * 批次 4 冒烟（不启动服务）：支付通知 / 银行短信自动记账 + ledger 工具 + device_event 路由 + 账本月报
 *   - parseTransaction / classifyExpense（白条账单不入账、正常消费入账、出行类提醒）
 *   - ingestLedgerEvent（同来源 2 分钟去重、跨来源 5 分钟合并、预算超支只提醒一次）
 *   - 手动补录 / 修改 / 删除 / 筛选 / 预算 / 月报文本
 *   - ledger 工具（summary / list / add / update / delete / budget / chart 图表）
 *   - device_event（sms_received → 自动入账；ticket/email 通知 → 对话回合；重复事件去重；[SILENT] 不投递）
 *   - 每月 1 号 10:00 后账本月报（只发一次、上月没账目不发）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LedgerStore } from '../service/core/ledger-store.mjs'
import {
  parseTransaction,
  classifyExpense,
  ingestLedgerEvent,
  addManualEntry,
  updateLedgerEntry,
  deleteLedgerEntry,
  listLedgerEntries,
  setMonthlyBudget,
  getBudgetStatus,
  formatEntryLine,
  formatSummaryText,
  buildMonthlyBrief,
  previousMonthKey,
} from '../service/core/notify-ledger.mjs'
import { renderLedgerChart } from '../service/core/ledger-chart.mjs'
import { createDeviceEventHandler } from '../service/core/device-events.mjs'
import { Scheduler } from '../service/core/scheduler.mjs'
import { ToolRegistry } from '../service/core/tools.mjs'
import { FileStore } from '../service/core/files.mjs'
import { DeliveryStore } from '../service/core/delivery-store.mjs'

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-notify-ledger-'))
const tz = 'Asia/Shanghai'

try {
  const store = new LedgerStore(tmp, { timezone: tz })

  // ── 1. 解析与分类 ──────────────────────────────────────────────────────────
  const jdBill = {
    kind: 'sms_received', app: '短信', title: '10684186820500000005',
    text: '【京东金融】您本期白条账单待还760.03元，自动扣款日12月23日。24h内回复FQ将760.03元分24期还，可减免总服务费100.32元，年化费率(单利)约12.20%。',
    at: Date.now(),
  }
  check('白条账单待还提醒不算花销（parseTransaction=null）', parseTransaction(jdBill) === null)

  const foodSms = {
    kind: 'sms_received', app: '短信', title: '95599',
    text: '【农业银行】您尾号1234账户12月20日09:32向美团付款30.00元，余额100.00元。',
    at: Date.now(),
  }
  const txFood = parseTransaction(foodSms)
  check('普通消费短信解析（美团 30 元 支出）', txFood && txFood.amount === 30 && txFood.direction === 'expense' && txFood.merchant === '美团', JSON.stringify(txFood))
  check('餐饮分类不提醒', classifyExpense(txFood.merchant, txFood.text).category === '餐饮' && classifyExpense(txFood.merchant, txFood.text).notify === false)

  const travelSms = {
    kind: 'sms_received', app: '短信', title: '95599',
    text: '【农业银行】您尾号1234账户12月20日09:32向铁路12306付款553.50元，余额100.00元。',
    at: Date.parse('2026-12-20T01:32:00Z'),
  }
  const txTravel = parseTransaction(travelSms)
  check('票务消费分类 交通出行/票务（提醒）', txTravel && txTravel.amount === 553.5 && classifyExpense(txTravel.merchant, txTravel.text).category === '交通出行' && classifyExpense(txTravel.merchant, txTravel.text).notify === true, JSON.stringify(txTravel))

  // ── 2. 入账 / 去重 / 合并 / 预算 ──────────────────────────────────────────
  const r1 = ingestLedgerEvent(store, 'u1', foodSms)
  check('短信入账成功（recorded）', r1.action === 'recorded' && r1.entry.amount === 30 && r1.notifyText === '', JSON.stringify(r1))
  const rdup = ingestLedgerEvent(store, 'u1', foodSms)
  check('同来源 2 分钟内重复推送去重（duplicate）', rdup.action === 'duplicate')
  check('账本只多了一笔', store.read('u1').entries.length === 1)

  const r2 = ingestLedgerEvent(store, 'u1', travelSms)
  check('出行消费入账并带提醒文案', r2.action === 'recorded' && /已记一笔/.test(r2.notifyText) && /「票务」/.test(r2.notifyText), JSON.stringify(r2))
  const alipayDup = {
    kind: 'payment_notification', app: '支付宝', title: '支付成功',
    text: '支付宝 铁路12306 付款成功 ¥553.50',
    at: Date.parse('2026-12-20T01:33:00Z'),
  }
  const r3 = ingestLedgerEvent(store, 'u1', alipayDup)
  const mergedEntry = store.read('u1').entries.find((e) => e.amount === 553.5)
  check('跨来源 5 分钟内同金额合并（merged，不重复入账）', r3.action === 'merged' && mergedEntry.sources.length === 2 && store.read('u1').entries.length === 2, JSON.stringify({ action: r3.action, sources: mergedEntry?.sources?.length }))
  check('合并后来源含银行短信+支付宝', (mergedEntry.sources || []).some((s) => s.kind === 'sms_received') && (mergedEntry.sources || []).some((s) => s.kind === 'payment_notification'))

  const ingnored = ingestLedgerEvent(store, 'u1', { kind: 'ticket_notification', app: '铁路12306', text: '出票成功 G1 北京南-上海', at: Date.now() })
  check('非支付类事件不触发记账（ignored）', ingnored.action === 'ignored')

  // 预算：设 100，补录 120 → 超支提醒一次
  setMonthlyBudget(store, 'u1', 100)
  const addManual = addManualEntry(store, 'u1', { amount: 120, merchant: '超市', time: '2026-12-21 10:00', note: '日用品' })
  check('手动补录按备注/商户自动分类（购物）', addManual.entry.category === '购物' && !!addManual.budgetText && /本月预算超了/.test(addManual.budgetText), JSON.stringify(addManual))
  const addManual2 = addManualEntry(store, 'u1', { amount: 5, merchant: '地铁' })
  check('同月预算超支只提醒一次', addManual2.budgetText === '')
  check('预算状态（超支）', getBudgetStatus(store, 'u1', '2026-12').exceeded === true)

  // ── 3. 查询 / 修改 / 删除 / 月报 ──────────────────────────────────────────
  const decList = listLedgerEntries(store, 'u1', { month: '2026-12' })
  check('按月筛选（12 月）', decList.length >= 3)
  const foodEntry = decList.find((e) => e.amount === 30)
  const line = formatEntryLine(foodEntry, tz)
  check('账目行含 id 与来源标签', line.includes(foodEntry.id) && line.includes('来源:银行短信'), line)

  const upd = updateLedgerEntry(store, 'u1', foodEntry.id, { category: '餐饮', detail: '外卖/餐饮', note: '午饭' })
  check('修改账目', upd.entry.detail === '外卖/餐饮' && upd.entry.note === '午饭')
  const del = deleteLedgerEntry(store, 'u1', foodEntry.id)
  check('删除账目', del.id === foodEntry.id && !store.read('u1').entries.some((e) => e.id === foodEntry.id))

  const summary = store.summarize(store.read('u1').entries, { month: '2026-12' })
  const summaryText = formatSummaryText(summary, { month: '2026-12', budget: store.budgetStatus(store.read('u1'), '2026-12') })
  check('汇总文本格式', summaryText.includes('📒 2026-12 账本') && summaryText.includes('预算 ¥100.00'))

  // 月报（上月=11 月）——给 u1 造一笔 11 月账
  addManualEntry(store, 'u1', { amount: 88, merchant: '书店', time: '2026-11-15 12:00' })
  const brief = buildMonthlyBrief(store, 'u1', '2026-11')
  check('月报文本（2026-11）', brief && brief.text.includes('📊 2026-11 月报') && brief.summary.expense === 88 && brief.month === '2026-11', JSON.stringify(brief))
  check('上月没有账目 → 月报为 null', buildMonthlyBrief(store, 'u1', '2026-08') === null)
  check('上一月计算（按配置时区，UTC 月初）', previousMonthKey(store, new Date('2027-01-01T02:00:00Z')) === '2026-12')

  // ── 4. 图表 ────────────────────────────────────────────────────────────────
  const chart = await renderLedgerChart(store, 'u1', { month: '2026-12' })
  check('账单图表 PNG（魔数 + 大小）', Buffer.isBuffer(chart.buffer) && chart.buffer.length > 5000 && chart.buffer[0] === 0x89 && chart.buffer[1] === 0x50, `size=${chart.buffer?.length}`)
  check('图表返回当月汇总', chart.month === '2026-12' && chart.summary.expense > 0)

  // ── 5. ledger 工具（ToolRegistry） ─────────────────────────────────────────
  const files = new FileStore(tmp, { maxUploadMb: 50 })
  const registry = new ToolRegistry({
    devices: { call: async () => ({ ok: true }) },
    memory: { add: () => ({}), list: () => [] },
    files,
    config: { scheduler: { timezone: tz }, limits: { execTimeoutMs: 60000 }, _dataDir: tmp },
    dataDir: tmp,
  })
  const ctx = { userId: 'u2', role: 'owner', media: [] }
  check('ledger 工具已注册', registry.schemas({ userId: 'u2', role: 'owner' }).some((t) => t.name === 'ledger'))
  const sumTxt = (await registry.execute('ledger', { action: 'summary' }, ctx)).data
  check('ledger summary 空账本', typeof sumTxt === 'string' && sumTxt.includes('📒'))
  const addRes = (await registry.execute('ledger', { action: 'add', amount: 20, merchant: '美团', note: '午饭' }, ctx)).data
  check('ledger add 补录返回账目行', /已补录/.test(addRes) && /led_\w+/.test(addRes), addRes)
  const listRes = (await registry.execute('ledger', { action: 'list', month: store.monthKey(new Date()) }, ctx)).data
  check('ledger list 返回明细', /共 1 条/.test(listRes) && /美团/.test(listRes), listRes)
  const idMatch = /\[(led_\w+)\]/.exec(listRes)
  const updRes = (await registry.execute('ledger', { action: 'update', id: idMatch?.[1], amount: 25, note: '涨价了' }, ctx)).data
  check('ledger update 修改金额', /已修改/.test(updRes) && /25\.00/.test(updRes), updRes)
  const budgetRes = (await registry.execute('ledger', { action: 'budget', monthly: 2000 }, ctx)).data
  check('ledger budget 设置', /已设月预算 ¥2000\.00/.test(budgetRes), budgetRes)
  const budgetGet = (await registry.execute('ledger', { action: 'budget' }, ctx)).data
  check('ledger budget 查看', /本月预算 ¥2000\.00/.test(budgetGet), budgetGet)
  const chartRes = (await registry.execute('ledger', { action: 'chart' }, ctx)).data
  check('ledger chart 生成并发回图片', /已生成/.test(chartRes) && ctx.media.length === 1 && ctx.media[0].kind === 'image' && ctx.media[0].mime === 'image/png', chartRes)
  const delRes = (await registry.execute('ledger', { action: 'delete', id: idMatch?.[1] }, ctx)).data
  check('ledger delete 删除', /已删除/.test(delRes), delRes)

  // ── 6. device_event 路由 ──────────────────────────────────────────────────
  const dir2 = path.join(tmp, 'events')
  fs.mkdirSync(dir2, { recursive: true })
  const ledger2 = new LedgerStore(dir2, { timezone: tz })
  const delivery2 = new DeliveryStore(dir2)
  let flushed = 0
  const schedulerStub = { flush: () => { flushed += 1; return 0 } }
  const turns = []
  let nextReply = '已收到票务通知，已为你建好提醒喵'
  const conversationStub = { runTurn: async (input) => { turns.push(input); return { ok: true, message: { text: nextReply } } } }
  const handler = createDeviceEventHandler({
    ledgerStore: ledger2,
    deliveryStore: delivery2,
    scheduler: schedulerStub,
    conversation: conversationStub,
    events: { emit: () => {} },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  })

  handler({ userId: 'u3', deviceId: 'd1', event: travelSms })
  const evEntries = ledger2.read('u3').entries
  check('device_event：票务消费短信自动入账', evEntries.length === 1 && evEntries[0].amount === 553.5)
  let items = delivery2.pending('u3')
  check('device_event：出行记账提醒进入投递队列', items.length === 1 && items[0].kind === 'ledger' && /已记一笔/.test(items[0].content), JSON.stringify(items))
  check('device_event：投递后触发 flush', flushed >= 1)

  handler({ userId: 'u3', deviceId: 'd1', event: foodSms })
  check('device_event：餐饮短信入账但不提醒', ledger2.read('u3').entries.length === 2 && delivery2.pending('u3').length === 1)

  const ticketEvent = { id: 'evt_ticket_1', kind: 'ticket_notification', app: '铁路12306', title: '出票成功', text: 'G1 北京南-上海 12月28日 09:00发车', at: Date.now() }
  handler({ userId: 'u3', deviceId: 'd1', event: ticketEvent })
  handler({ userId: 'u3', deviceId: 'd1', event: ticketEvent })
  await sleep(30)
  check('device_event：票务通知走对话回合（重复事件去重）', turns.length === 1 && turns[0].text.includes('票务行程自动同步') && turns[0].channel === 'device-event', JSON.stringify(turns.map((t) => t.text.slice(0, 20))))
  items = delivery2.pending('u3')
  check('device_event：票务处理结果进入投递队列', items.length === 2 && items[1].kind === 'device-ticket' && /已为你建好提醒/.test(items[1].content), JSON.stringify(items))

  nextReply = '[SILENT]'
  handler({ userId: 'u3', deviceId: 'd1', event: { id: 'evt_mail_1', kind: 'email_notification', app: 'QQ邮箱', title: '新邮件', text: '来自教务处：选课通知', at: Date.now() } })
  await sleep(30)
  check('device_event：邮件通知走邮件检查 prompt', turns.length === 2 && turns[1].text.includes('新邮件自动检查'))
  check('device_event：[SILENT] 不投递', delivery2.pending('u3').length === 2)

  handler({ userId: 'u3', deviceId: 'd1', event: { kind: 'unknown_kind', text: 'x' } })
  await sleep(10)
  check('device_event：未知类型忽略', turns.length === 2)

  // 短信实时分类：没被记账规则认出来的短信 → 走一轮实时分类对话（静默/提醒由模型判断）
  nextReply = '你预约的口腔科门诊记得明天 9 点去喵'
  handler({ userId: 'u3', deviceId: 'd1', event: { id: 'evt_sms_hosp', kind: 'sms_received', app: '短信', title: '1069999', text: '【某医院】您已预约12月28日09:00口腔科门诊，请按时就诊。', at: Date.now() } })
  await sleep(40)
  check('device_event：非记账短信走实时分类回合', turns.length === 3 && turns[2].text.includes('短信监控｜实时推送') && turns[2].channel === 'device-event', JSON.stringify(turns.map((t) => t.text.slice(0, 20))))
  check('device_event：实时分类提醒进入投递队列', delivery2.pending('u3').some((i) => i.kind === 'device-sms' && /口腔科/.test(i.content)), JSON.stringify(delivery2.pending('u3').map((i) => i.kind)))

  handler({ userId: 'u3', deviceId: 'd1', event: { id: 'evt_sms_otp', kind: 'sms_received', app: '短信', title: '1069000', text: '【某平台】验证码 123456，5分钟内有效', at: Date.now() } })
  handler({ userId: 'u3', deviceId: 'd1', event: { id: 'evt_sms_ad', kind: 'sms_received', app: '短信', title: '1069000', text: '【某商城】优惠活动，点击领取，拒收请回复R', at: Date.now() } })
  await sleep(30)
  check('device_event：验证码/营销短信不触发实时分类', turns.length === 3)

  // ── 7. 每月 1 号 10:00 账本月报 ───────────────────────────────────────────
  const dir3 = path.join(tmp, 'monthly')
  fs.mkdirSync(dir3, { recursive: true })
  const ledger3 = new LedgerStore(dir3, { timezone: tz })
  const delivery3 = new DeliveryStore(dir3)
  addManualEntry(ledger3, 'u4', { amount: 66, merchant: '餐厅', time: '2026-11-20 18:00' })
  const sched = new Scheduler({
    config: { scheduler: { timezone: tz } },
    auth: { users: [] },
    scheduleStore: { dataDir: dir3 },
    cronStore: { list: () => [], due: () => [] },
    deliveryStore: delivery3,
    sessionStore: null,
    conversation: {},
    events: { hasClients: () => false },
    ledgerStore: ledger3,
  })
  const nov30 = new Date('2026-11-30T14:00:00Z') // 北京 11-30 22:00
  const dec1Early = new Date('2026-12-01T01:30:00Z') // 北京 12-01 09:30
  const dec1Ten = new Date('2026-12-01T02:30:00Z') // 北京 12-01 10:30
  check('月报：11-30 不发', sched.checkLedgerMonthlyBrief('u4', nov30) === false)
  check('月报：1 号 9:30 不发', sched.checkLedgerMonthlyBrief('u4', dec1Early) === false)
  const sent = sched.checkLedgerMonthlyBrief('u4', dec1Ten)
  const monthlyItems = delivery3.pending('u4')
  check('月报：1 号 10:30 发上月简报', sent === true && monthlyItems.length === 1 && monthlyItems[0].kind === 'ledger-monthly' && monthlyItems[0].content.includes('2026-11 月报') && monthlyItems[0].content.includes('66.00'), JSON.stringify(monthlyItems))
  check('月报：同月不重复发', sched.checkLedgerMonthlyBrief('u4', dec1Ten) === false && delivery3.pending('u4').length === 1)
  check('月报：上月没账目的用户不发', sched.checkLedgerMonthlyBrief('u5', dec1Ten) === false && delivery3.pending('u5').length === 0)
  check('LedgerStore 记录 lastBriefMonth', ledger3.read('u4').lastBriefMonth === '2026-11')

  // ── 8. /ws/device 设备通道：device_event 消息 → 路由回调 ──────────────────
  const dir4 = path.join(tmp, 'wsdevice')
  fs.mkdirSync(dir4, { recursive: true })
  const ledger4 = new LedgerStore(dir4, { timezone: tz })
  const delivery4 = new DeliveryStore(dir4)
  const wsHandler = createDeviceEventHandler({
    ledgerStore: ledger4,
    deliveryStore: delivery4,
    scheduler: { flush: () => 0 },
    conversation: { runTurn: async () => ({ ok: true, message: { text: '[SILENT]' } }) },
    events: { emit: () => {} },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  })
  const { attachDeviceChannel } = await import('../service/channels/device.mjs')
  const { EventEmitter } = await import('node:events')
  const conn = new EventEmitter()
  conn.sent = []
  conn.send = (text) => { conn.sent.push(text) }
  conn.close = () => {}
  const registered = []
  attachDeviceChannel({
    conn,
    auth: { findDeviceByToken: (token) => (token === 'dev-token' ? { userId: 'u6', deviceId: 'd6' } : null), touchDevice: () => {} },
    devices: {
      touch: () => {},
      register: (c, info) => { registered.push(info) },
      unregister: () => {},
      handleResult: () => {},
      list: () => [],
    },
    events: { emit: () => {} },
    config: { compat: { minSupportedProtocol: 1 } },
    onDeviceEvent: wsHandler,
  })
  conn.emit('message', JSON.stringify({ type: 'auth', token: 'dev-token' }))
  conn.emit('message', JSON.stringify({ type: 'hello', deviceId: 'd6', name: 'Smoke Android', caps: ['android.app.status'], platform: 'android', protocol: 1 }))
  check('设备通道认证 + hello 注册', registered.length === 1 && registered[0].userId === 'u6' && conn.sent.some((s) => s.includes('hello_ack')))
  conn.emit('message', JSON.stringify({
    type: 'device_event', id: 'evt_ws_1', kind: 'sms_received', package: 'sms', app: '短信', title: '95599',
    text: '【农业银行】您尾号1234账户12月20日09:32向铁路12306付款553.50元，余额100.00元。', at: Date.now(),
  }))
  check('device_event 经设备通道 → 自动入账 + 提醒投递', ledger4.read('u6').entries.length === 1 && delivery4.pending('u6').some((i) => i.kind === 'ledger'), JSON.stringify(delivery4.pending('u6')))
  conn.emit('message', JSON.stringify({ type: 'device_event', kind: '' }))
  check('空 kind 的 device_event 被忽略', ledger4.read('u6').entries.length === 1)
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1

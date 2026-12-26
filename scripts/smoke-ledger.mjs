/**
 * 账本存储冒烟（秒级，不启动服务）：
 *   - 月份归类按配置时区（跨月边界）
 *   - 汇总 / 分类 / 预算 / 月份列表（对齐 Jarvis 账本口径）
 *   - 空账本视图
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LedgerStore } from '../service/core/ledger-store.mjs'

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

const tz = 'Asia/Shanghai'
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-ledger-'))
try {
  const store = new LedgerStore(tmp, { timezone: tz })
  check('月份按配置时区归类（UTC 11-30 16:30 = 北京 12-01 00:30 → 12 月）',
    store.monthKey('2026-11-30T16:30:00.000Z') === '2026-12' && store.monthKey('2026-11-30T15:59:00.000Z') === '2026-11')

  const empty = store.view('u1', '', new Date('2026-12-26T12:00:00.000Z'))
  check('空账本视图形状', empty.month === '2026-12' && empty.summary.expense === 0 && empty.summary.income === 0 && empty.entries.length === 0 && empty.budget.monthly === 0 && Array.isArray(empty.months), JSON.stringify(empty))

  const ledger = store.read('u1')
  ledger.entries.push(
    { id: 'led_1', time: '2026-12-19T08:54:45.109Z', amount: 7, direction: 'expense', merchant: '', channel: 'alipay', channelLabel: '支付宝', category: '其他', detail: '', sources: [{ kind: 'payment_notification', app: '支付宝' }] },
    { id: 'led_2', time: '2026-12-20T02:00:00.000Z', amount: 35.5, direction: 'expense', merchant: '美团', channel: 'wechat', channelLabel: '微信支付', category: '餐饮', detail: '外卖', sources: [{ kind: 'payment_notification', app: '微信' }] },
    { id: 'led_3', time: '2026-12-21T03:00:00.000Z', amount: 20, direction: 'income', merchant: '退款', category: '其他', sources: [{ kind: 'manual' }] },
    { id: 'led_4', time: '2026-11-10T03:00:00.000Z', amount: 100, direction: 'expense', merchant: '超市', category: '购物', detail: '日用品', sources: [] },
    { id: 'led_5', time: '2026-12-31T15:30:00.000Z', amount: 9.9, direction: 'expense', merchant: '月末夜间', category: '餐饮', detail: '夜宵', sources: [] },
  )
  ledger.budget = { monthly: 40, alertedMonth: '' }
  store.write('u1', ledger)

  const dec = store.view('u1', '2026-12', new Date('2026-12-26T12:00:00.000Z'))
  check('12 月汇总（含跨月边界的北京 1-1 00:30 那笔）', dec.summary.expense === 52.4 && dec.summary.income === 20 && dec.summary.count === 4, JSON.stringify(dec.summary))
  check('分类汇总按用途', dec.summary.byCategory['餐饮']?.total === 45.4 && dec.summary.byCategory['餐饮']?.count === 2 && dec.summary.byCategory['餐饮']?.details['外卖'] === 35.5 && dec.summary.byCategory['其他']?.total === 7, JSON.stringify(dec.summary.byCategory))
  check('明细倒序', dec.entries.length === 4 && dec.entries[0].id === 'led_5' && dec.entries[dec.entries.length - 1].id === 'led_1', dec.entries.map((e) => e.id).join(','))
  check('月份列表倒序', JSON.stringify(dec.months) === JSON.stringify(['2026-12', '2026-11']), JSON.stringify(dec.months))
  check('预算状态（超支）', dec.budget.monthly === 40 && dec.budget.spent === 52.4 && dec.budget.exceeded === true && dec.budget.percent === 131 && dec.budget.remaining === -12.4, JSON.stringify(dec.budget))

  const nov = store.view('u1', '2026-11', new Date('2026-12-26T12:00:00.000Z'))
  check('11 月视图', nov.summary.expense === 100 && nov.summary.count === 1 && nov.budget.spent === 100 && nov.budget.exceeded === true, JSON.stringify(nov.summary))
  const badMonth = store.view('u1', 'not-a-month', new Date('2026-12-26T12:00:00.000Z'))
  check('非法月份回退当前月', badMonth.month === '2026-12')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1

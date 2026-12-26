/**
 * 账单图表渲染（node-canvas → PNG Buffer）：
 *   左侧：当月分类占比环形图 + 图例
 *   右侧：近 6 个月支出柱状趋势
 *   顶部：当月总支出 / 收入 / 笔数 / 预算进度
 *
 * 数据来自 LedgerStore（与 /api/v1/ledger 同一份账本）；供 ledger 工具的 chart 动作使用。
 */
import { zonedParts } from './tz.mjs'

const PALETTE = ['#1c5140', '#2e8b6a', '#57b894', '#8fd3b2', '#c9a45c', '#d98c5f', '#b36a8c', '#6b8fd6', '#8a94a6', '#c9ced6']
const FONT = '"Noto Sans CJK SC", "Microsoft YaHei", "Segoe UI", sans-serif'
const W = 1000
const H = 640

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2)
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}

function shiftMonth(mk, delta) {
  const [y, m] = mk.split('-').map(Number)
  const d = new Date(Date.UTC(y, m - 1 + delta, 1))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

function compactMoney(n) {
  const v = Number(n) || 0
  if (Math.abs(v) >= 10000) return `${(v / 10000).toFixed(2)}万`
  return v % 1 === 0 ? String(v) : v.toFixed(2)
}

function fullMoney(n) {
  const v = Number(n) || 0
  return '¥' + v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/**
 * @param {import('./ledger-store.mjs').LedgerStore} store
 * @returns {{ buffer: Buffer, month: string, summary: object, budget: object }}
 */
export async function renderLedgerChart(store, userId, { month = '' } = {}) {
  let createCanvas
  try {
    ({ createCanvas } = await import('@napi-rs/canvas'))
  } catch (err) {
    throw new Error(`账单图表需要 @napi-rs/canvas 依赖：${err?.message || err}`)
  }
  const ledger = store.read(userId)
  const mk = /^\d{4}-\d{2}$/.test(String(month || '')) ? month : store.monthKey(new Date())
  const [year, mon] = mk.split('-').map(Number)
  const summary = store.summarize(ledger.entries, { month: mk })
  const budget = store.budgetStatus(ledger, mk)

  const trend = []
  for (let i = -5; i <= 0; i++) {
    const key = shiftMonth(mk, i)
    trend.push({ key, expense: store.summarize(ledger.entries, { month: key }).expense })
  }

  const canvas = createCanvas(W, H)
  const ctx = canvas.getContext('2d')

  // 背景
  ctx.fillStyle = '#f7f5ef'
  ctx.fillRect(0, 0, W, H)

  // 标题
  ctx.fillStyle = '#1d2521'
  ctx.font = `600 28px ${FONT}`
  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'
  ctx.fillText(`${year}年${mon}月 账单`, 40, 62)
  ctx.font = `13px ${FONT}`
  ctx.fillStyle = '#6f7a73'
  ctx.fillText(`共 ${summary.count} 笔 · Polaris 自动记账`, 40, 86)

  // 顶部统计卡片
  roundRect(ctx, 40, 106, 380, 126, 16)
  ctx.fillStyle = '#ffffff'
  ctx.fill()
  ctx.strokeStyle = '#dcd8cc'
  ctx.lineWidth = 1
  ctx.stroke()

  ctx.fillStyle = '#6f7a73'
  ctx.font = `13px ${FONT}`
  ctx.fillText('本月支出', 62, 136)
  ctx.fillStyle = '#123b2f'
  ctx.font = `700 40px ${FONT}`
  ctx.fillText(fullMoney(summary.expense), 62, 182)
  ctx.fillStyle = '#6f7a73'
  ctx.font = `13px ${FONT}`
  ctx.fillText(`收入 ${fullMoney(summary.income)} · ${summary.count} 笔`, 62, 212)

  // 预算卡
  roundRect(ctx, 444, 106, 516, 126, 16)
  ctx.fillStyle = '#ffffff'
  ctx.fill()
  ctx.strokeStyle = '#dcd8cc'
  ctx.stroke()
  if (budget.monthly > 0) {
    ctx.fillStyle = '#6f7a73'
    ctx.font = `13px ${FONT}`
    const pct = budget.percent
    const over = budget.exceeded
    ctx.fillText(over ? '本月预算（已超支）' : '本月预算', 466, 136)
    ctx.textAlign = 'right'
    ctx.fillStyle = over ? '#a33a2b' : '#123b2f'
    ctx.font = `600 15px ${FONT}`
    ctx.fillText(`${fullMoney(budget.monthly)} · 已用 ${pct}%`, 938, 136)
    ctx.textAlign = 'left'
    // 进度条
    const barX = 466, barY = 154, barW = 472, barH = 14
    roundRect(ctx, barX, barY, barW, barH, 7)
    ctx.fillStyle = '#ece9df'
    ctx.fill()
    const ratio = Math.min(1, budget.spent / budget.monthly)
    if (ratio > 0) {
      roundRect(ctx, barX, barY, Math.max(10, barW * ratio), barH, 7)
      ctx.fillStyle = over ? '#a33a2b' : '#1c5140'
      ctx.fill()
    }
    ctx.fillStyle = over ? '#a33a2b' : '#6f7a73'
    ctx.font = `13px ${FONT}`
    ctx.fillText(
      over
        ? `已花 ${fullMoney(budget.spent)}，超支 ${fullMoney(budget.spent - budget.monthly)}`
        : `已花 ${fullMoney(budget.spent)}，剩余 ${fullMoney(budget.monthly - budget.spent)}`,
      466, 198
    )
  } else {
    ctx.fillStyle = '#6f7a73'
    ctx.font = `13px ${FONT}`
    ctx.fillText('本月预算', 466, 136)
    ctx.fillStyle = '#8a938d'
    ctx.font = `15px ${FONT}`
    ctx.fillText('还没设置预算', 466, 172)
    ctx.font = `12px ${FONT}`
    ctx.fillText('说一句「设置月预算 3000」就能开启超支提醒', 466, 198)
  }

  // ── 分类环形图 ──
  const cats = Object.entries(summary.byCategory)
    .map(([name, v]) => ({ name, total: v.total, count: v.count }))
    .sort((a, b) => b.total - a.total)
  let slices = cats
  if (cats.length > 7) {
    const top = cats.slice(0, 6)
    const rest = cats.slice(6).reduce((acc, c) => ({ name: '其他', total: acc.total + c.total, count: acc.count + c.count }), { name: '其他', total: 0, count: 0 })
    slices = [...top, rest]
  }

  const cx = 236, cy = 398, R = 122, r = 74
  ctx.beginPath()
  ctx.arc(cx, cy, R, 0, Math.PI * 2)
  ctx.arc(cx, cy, r, 0, Math.PI * 2, true)
  ctx.fillStyle = '#ece9df'
  ctx.fill()

  if (summary.expense > 0 && slices.length) {
    let start = -Math.PI / 2
    slices.forEach((s, i) => {
      const frac = s.total / summary.expense
      const end = start + frac * Math.PI * 2
      ctx.beginPath()
      ctx.arc(cx, cy, R, start, end)
      ctx.arc(cx, cy, r, end, start, true)
      ctx.closePath()
      ctx.fillStyle = PALETTE[i % PALETTE.length]
      ctx.fill()
      // 扇区之间留一条细缝
      ctx.strokeStyle = '#f7f5ef'
      ctx.lineWidth = 2
      ctx.stroke()
      start = end
    })
  }
  ctx.textAlign = 'center'
  ctx.fillStyle = '#6f7a73'
  ctx.font = `12px ${FONT}`
  ctx.fillText('支出', cx, cy - 10)
  ctx.fillStyle = '#123b2f'
  ctx.font = `600 20px ${FONT}`
  ctx.fillText(summary.expense > 0 ? `¥${compactMoney(summary.expense)}` : '¥0', cx, cy + 18)
  ctx.textAlign = 'left'

  // 图例
  let ly = 300
  if (!slices.length) {
    ctx.fillStyle = '#8a938d'
    ctx.font = `13px ${FONT}`
    ctx.fillText('这个月还没有支出记录', 404, 330)
  }
  for (let i = 0; i < slices.length; i++) {
    const s = slices[i]
    const pct = summary.expense > 0 ? Math.round((s.total / summary.expense) * 100) : 0
    ctx.fillStyle = PALETTE[i % PALETTE.length]
    roundRect(ctx, 404, ly - 11, 12, 12, 3)
    ctx.fill()
    ctx.fillStyle = '#1d2521'
    ctx.font = `14px ${FONT}`
    ctx.fillText(s.name, 424, ly)
    ctx.fillStyle = '#6f7a73'
    ctx.font = `13px ${FONT}`
    ctx.textAlign = 'right'
    ctx.fillText(`${fullMoney(s.total)} · ${pct}%`, 640, ly)
    ctx.textAlign = 'left'
    ly += 30
    if (ly > 560) break
  }

  // ── 近 6 个月趋势 ──
  const tx = 676, ty = 300, tw = 288, th = 250
  ctx.fillStyle = '#1d2521'
  ctx.font = `600 15px ${FONT}`
  ctx.fillText('近 6 个月支出', tx, 270)

  const maxV = Math.max(...trend.map((t) => t.expense), 0)
  const baseY = ty + th - 26
  const barW = 30
  const gap = (tw - barW * trend.length) / Math.max(1, trend.length - 1)
  if (maxV <= 0) {
    ctx.fillStyle = '#8a938d'
    ctx.font = `13px ${FONT}`
    ctx.fillText('还没有历史数据', tx, ty + 40)
  }
  for (let i = 0; i < trend.length; i++) {
    const t = trend[i]
    const x = tx + i * (barW + gap)
    const h = maxV > 0 ? Math.max(2, (t.expense / maxV) * (th - 54)) : 2
    const y = baseY - h
    const isCurrent = i === trend.length - 1
    roundRect(ctx, x, y, barW, h, 6)
    ctx.fillStyle = isCurrent ? '#1c5140' : '#9dc7b5'
    ctx.fill()
    ctx.textAlign = 'center'
    ctx.fillStyle = isCurrent ? '#123b2f' : '#6f7a73'
    ctx.font = `11px ${FONT}`
    if (t.expense > 0) ctx.fillText(`¥${compactMoney(t.expense)}`, x + barW / 2, y - 6)
    ctx.fillStyle = '#6f7a73'
    ctx.font = `12px ${FONT}`
    ctx.fillText(`${Number(t.key.split('-')[1])}月`, x + barW / 2, baseY + 18)
    ctx.textAlign = 'left'
  }
  // 基线
  ctx.strokeStyle = '#dcd8cc'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(tx, baseY + 1)
  ctx.lineTo(tx + tw, baseY + 1)
  ctx.stroke()

  // 页脚
  const now = new Date()
  const p = zonedParts(now, store.timezone)
  const stamp = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`
  ctx.fillStyle = '#a0a8a2'
  ctx.font = `11px ${FONT}`
  ctx.textAlign = 'right'
  ctx.fillText(`Polaris 记账 · 生成于 ${stamp}`, W - 40, H - 24)
  ctx.textAlign = 'left'

  return { buffer: canvas.toBuffer('image/png'), month: mk, summary, budget }
}

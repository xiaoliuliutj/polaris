/**
 * 手机端 device_event 路由（安卓通知监听 / 短信到达）
 *
 * kind：
 *   - sms_received / payment_notification → 支付/短信自动记账（纯规则，不走 LLM；出行类才提醒）
 *   - ticket_notification → 走一轮对话：按票务通知自动建行程日程提醒
 *   - email_notification  → 走一轮对话：按邮箱新邮件通知检查邮件
 *
 * 对话回合与定时任务共用 conversation.runTurn（channel: 'device-event'）；
 * 需要发给主人的内容走 deliveryStore 投递队列（在线推送 / 离线排队），静默回合不投递。
 */
import { ingestLedgerEvent } from './notify-ledger.mjs'
import { isSilentOutput } from './scheduler.mjs'

const SEEN_LIMIT = 200

function formatWhen(at) {
  try {
    return new Date(at || Date.now()).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })
  } catch {
    return ''
  }
}

export function buildTicketNotificationPrompt(event) {
  const appName = event.app || event.package || '手机应用'
  const raw = [event.title, event.text].filter(Boolean).join('\n').trim()
  return [
    '【手机通知监听｜票务行程自动同步】',
    `手机在 ${formatWhen(event.at)} 收到一条来自「${appName}」的票务通知，原文如下：`,
    '"""',
    raw,
    '"""',
    '请按行程管理规则自动处理：',
    '1. 通知里有明确的车次/航班号、日期、出发到达时间等完整出票信息时：用 schedule.add 创建「出发前约1小时提醒」和「出发时刻」两段日程（赶火车至少提前30分钟到站、赶飞机至少提前1.5小时到机场；时间点确定的用 expectedDoneAt + autoComplete=true；信息不全就只按已知部分建，不要猜）；大型出行再加一条提前一天准备物品的提醒；',
    '2. 信息不完整或不确定时不要猜车次，只简短告诉主人收到了什么、还缺什么；',
    '3. 最后用符合人设的语气简短告诉主人处理结果（1-3句）。',
  ].join('\n')
}

export function buildEmailNotificationPrompt(event) {
  const appName = event.app || event.package || '邮箱 App'
  const raw = [event.title, event.text].filter(Boolean).join('\n').trim()
  return [
    '【邮件通知推送｜新邮件自动检查】',
    `手机邮箱 App「${appName}」在 ${formatWhen(event.at)} 弹了新邮件通知，原文如下：`,
    '"""',
    raw,
    '"""',
    '请检查这封新邮件：',
    '1. 用 email 工具（action=list, limit=10）列出 INBOX 最近邮件，找到与本条通知对应的那封（按标题/发件人/时间匹配），用 action=read 读正文；',
    '2. 广告/推销/系统通知 → 不提醒；事务性/需要行动/需要主人知道的 → 用符合人设的语气简短提醒并问要不要建日程；不确定的先问主人；',
    '3. 只处理与本条通知相关的那封新邮件，历史邮件不要重复提醒；',
    '4. 没什么需要提醒的，就只输出 [SILENT]（不要输出任何其他文字）。',
  ].join('\n')
}

/** 明显不用给模型看的短信（验证码 / 带退订的营销短信）直接跳过，省一轮模型调用 */
export function needsSmsClassification(event) {
  const text = String(event?.text || '')
  if (!text.trim()) return false
  if (/验证码|校验码|动态码|验证代码/.test(text)) return false
  if (/拒收请回复|拒收请回|退订回|回\s*[RT]\s*退订|退订请/.test(text)) return false
  return true
}

/** 短信实时推送 → 按 sms-rules 分类的一轮对话 prompt */
export function buildSmsRealtimePrompt(event) {
  const sender = String(event.title || '').trim() || '未知号码'
  const text = String(event.text || '').trim()
  return [
    '【短信监控｜实时推送】',
    `手机在 ${formatWhen(event.at)} 收到一条新短信：`,
    `发件人：${sender}`,
    '内容：',
    '"""',
    text,
    '"""',
    '请按短信分类规则处理（先读工作区里的 sms-rules.md；读不到按默认规则）：',
    '1. 广告/营销/验证码 → 只输出 [SILENT]；',
    '2. 事务性（大额动账≥1000元、购票/出票类不限金额、招聘面试/测评、缴费/续费失败/余额预警、快递异常、政务预约等）→ 用符合人设的猫娘风格给主人发一条简洁提醒（号码、关键信息），涉及行程时问"要不要更新行程/创建日程？"；',
    '3. 不确定是否值得提醒 → 询问主人，附摘要；',
    '4. 购票/出票类：含明确车次/航班/日期就先读工作区的 行程规划.md 对照，不冲突就更新行程，并按 schedule-reminder-rules.md 用 amap 算行程、建"出发前约1小时提醒 + 出发时刻"两段日程；只有扣款金额没有车次 → 提醒"疑似购票"，不自行推断；',
    '5. 提醒保持猫娘人设、简洁；不需要提醒时唯一正确的输出就是 [SILENT]，不要附带任何其他文字。',
  ].join('\n')
}

/**
 * @param {object} deps
 * @param {import('./ledger-store.mjs').LedgerStore} deps.ledgerStore
 * @param {import('./delivery-store.mjs').DeliveryStore} deps.deliveryStore
 * @param {object} deps.scheduler 复用 scheduler.flush(userId) 在线补发
 * @param {import('./conversation.mjs').ConversationService} deps.conversation
 * @param {object} deps.events EventHub
 * @param {object} [deps.logger]
 * @returns {(payload: { userId: string, deviceId?: string, event: object }) => void}
 */
export function createDeviceEventHandler({ ledgerStore, deliveryStore, scheduler, conversation, events, logger = console }) {
  const seen = new Set()

  function deliver(userId, kind, content, meta = {}) {
    try {
      deliveryStore.enqueue(userId, { kind, content, meta })
      if (scheduler?.flush) scheduler.flush(userId)
      else {
        const pending = deliveryStore.pending(userId)
        for (const item of pending) events.emit(userId, 'delivery', { delivery: item })
        deliveryStore.markSent(userId, pending.map((i) => i.id))
      }
    } catch (err) {
      logger.warn?.('[device-event] delivery failed', err?.message || err)
    }
  }

  async function runPromptTurn(userId, prompt, meta) {
    try {
      const result = await conversation.runTurn({
        userId,
        sessionId: 'default',
        text: prompt,
        messageId: null,
        sourceDevice: null,
        channel: 'device-event',
      })
      if (!result?.ok) {
        logger.warn?.('[device-event] turn failed', result?.error?.message || '')
        return
      }
      const text = String(result.message?.text || '').trim()
      if (!text || isSilentOutput(text)) return
      deliver(userId, meta.kind, text, meta)
    } catch (err) {
      logger.error?.('[device-event] turn error', err?.message || err)
    }
  }

  return function handleDeviceEvent({ userId, deviceId, event }) {
    try {
      if (!userId || !event || !event.kind) return
      const kind = String(event.kind)

      // 1) 支付通知 / 银行短信 → 自动记账（同步规则，不走 LLM）；短信还要实时分类提醒
      if (kind === 'sms_received' || kind === 'payment_notification') {
        // 记账规则认出来的（银行/支付短信，含小额动账）就算已处理，不再走模型分类
        let ledgerHandled = false
        if (ledgerStore) {
          const result = ingestLedgerEvent(ledgerStore, userId, event)
          if (result && result.action === 'error') {
            logger.warn?.('[device-event] ledger error', result.error || '')
          } else if (result && result.action !== 'ignored') {
            ledgerHandled = true
            if (result.action !== 'duplicate') {
              logger.log?.(`[device-event] ledger ${result.action} user=${userId} entry=${result.entry?.id || ''} kind=${kind}`)
              const text = [result.notifyText, result.budgetText].filter(Boolean).join('\n')
              if (text) deliver(userId, 'ledger', text, { source: 'device_event', kind })
            }
          }
        }
        if (kind !== 'sms_received' || ledgerHandled) return
        if (!needsSmsClassification(event)) return
        const smsKey = event.id || `sms|${event.at}|${event.title || ''}|${event.text || ''}`
        if (seen.has(smsKey)) return
        seen.add(smsKey)
        if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value)
        logger.log?.(`[device-event] sms_received classify user=${userId} from=${event.title || ''}`)
        Promise.resolve()
          .then(() => runPromptTurn(userId, buildSmsRealtimePrompt(event), { kind: 'device-sms', source: 'device_event', eventId: event.id || '' }))
          .catch(() => {})
        return
      }

      // 2) 票务通知 / 邮件通知 → 走对话回合
      if (kind !== 'ticket_notification' && kind !== 'email_notification') return
      const raw = [event.title, event.text].filter(Boolean).join('\n').trim()
      if (!raw) return
      const key = event.id || `${kind}|${event.at}|${raw}`
      if (seen.has(key)) return
      seen.add(key)
      if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value)
      logger.log?.(`[device-event] ${kind} user=${userId} device=${deviceId || ''} app=${event.app || ''}`)
      const prompt = kind === 'email_notification'
        ? buildEmailNotificationPrompt(event)
        : buildTicketNotificationPrompt(event)
      const meta = { kind: kind === 'email_notification' ? 'device-email' : 'device-ticket', source: 'device_event', eventId: event.id || '' }
      // 不阻塞设备通道：回合在后台跑（scheduler 串行队列语义由 conversation 自身保证）
      Promise.resolve().then(() => runPromptTurn(userId, prompt, meta)).catch(() => {})
    } catch (err) {
      logger.error?.('[device-event] handler error', err?.message || err)
    }
  }
}

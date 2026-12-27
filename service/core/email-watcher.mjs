/**
 * 邮箱实时监控（IMAP IDLE 推送，不轮询）
 *
 * 给配置了邮箱（tools.json 的 email 配置）的账号维持一条 IMAP 长连：
 *   - mailboxOpen(INBOX) 后由 imapflow 自动进入 IDLE，收件箱有新邮件时触发 exists 事件
 *   - 稍微防抖（多封合并）后跑一轮「邮件监控」对话回合（与 email-watch 定时任务同一套流程）
 *   - 有要提醒的内容经投递队列推给主人（在线直推 / 离线排队）；静默回合不投递
 *   - 连接断了由 sweep 定时器重新拉起（sweep 只是重连检查，不做邮件轮询）
 */
import { ImapFlow } from 'imapflow'
import { resolveEmailConfig } from './email.mjs'
import { isSilentOutput } from './scheduler.mjs'

const SWEEP_MS = 60_000
const DEBOUNCE_MS = 1_500

export function buildEmailRealtimePrompt(count = 0) {
  return [
    '【邮件监控｜实时推送】',
    '',
    `收件箱刚有新邮件到达（IMAP 实时推送${count ? `，当前共 ${count} 封` : ''}）。按以下步骤处理：`,
    '',
    '1. 读取工作区的 email-watch-state.json 获取 lastProcessedUid（读失败用 0）；读取 email-rules.md（读失败则忽略）。',
    '2. 调用 email 工具（action=list, limit=20）列出 INBOX 最近邮件。',
    '3. 找出 uid > lastProcessedUid 的新邮件。如果没有新邮件：只输出 [SILENT]，不要输出任何其他文字。',
    '4. 对新邮件逐封用 email 工具（action=read）读正文，按规则分类：',
    '   A. 广告/推销/垃圾/系统通知 → 静默跳过（参考 email-rules.md 的不提醒清单）',
    '   B. 事务性/需要行动（面试、笔试、测评、会议、活动、缴费/账单截止、快递异常、航班火车变动、合同/Offer、体检等）→ 需要提醒',
    '   C. 不确定是否值得提醒 → 询问主人，附简要内容，并问"这类邮件以后怎么处理"',
    '5. 对 B 类邮件：给主人发一条简洁的猫娘风格提醒（主题、发件人、关键时间/事项），并问"要不要创建日程？"；邮件里有明确时间地点可给出建议日程时间。',
    '6. 创建日程时如涉及外出：先读 schedule-reminder-rules.md，按规则用 amap 算行程、建"出发前约1小时提醒 + 出发时刻提醒"的多段日程；大型出行提前一天提醒准备。',
    '7. 处理完后把 email-watch-state.json 的 lastProcessedUid 更新为本批邮件的最大 uid（包括跳过不提醒的），updatedAt 更新为当前时间。',
    '8. 如果主人对某类邮件有新意见，把规则追加到 email-rules.md。',
    '',
    '注意：',
    '- 广告/推销绝不提醒',
    '- 提醒保持猫娘人设、简洁',
    '- 没有提醒要发时，唯一正确的输出就是 [SILENT]，绝不能附带任何其他文字',
  ].join('\n')
}

export function createEmailWatcher({ dataDir, auth, conversation, deliveryStore, scheduler, logger = console }) {
  const conns = new Map() // userId -> { client, connecting }
  let stopped = false
  let sweepTimer = null

  async function runCheck(userId, count) {
    try {
      const result = await conversation.runTurn({
        userId,
        sessionId: 'default',
        text: buildEmailRealtimePrompt(count),
        messageId: null,
        sourceDevice: null,
        channel: 'device-event',
      })
      if (!result?.ok) {
        logger.warn?.('[email-watcher] turn failed', userId, result?.error?.message || '')
        return
      }
      const text = String(result.message?.text || '').trim()
      if (!text || isSilentOutput(text)) return
      deliveryStore.enqueue(userId, { kind: 'email', content: text, meta: { source: 'email_watcher' } })
      scheduler?.flush?.(userId)
    } catch (err) {
      logger.warn?.('[email-watcher] turn error', err?.message || err)
    }
  }

  async function connectUser(userId) {
    if (stopped) return
    let state = conns.get(userId)
    if (!state) {
      state = { client: null, connecting: false, pending: null }
      conns.set(userId, state)
    }
    if (state.client || state.connecting) return
    const cfg = resolveEmailConfig(dataDir, userId)
    if (!cfg) return
    state.connecting = true
    const client = new ImapFlow({
      host: cfg.imapHost,
      port: cfg.imapPort,
      secure: true,
      auth: { user: cfg.email, pass: cfg.password },
      logger: false,
      clientInfo: { name: 'Polaris', version: '1.0.0', vendor: 'Polaris' },
    })
    client.on('exists', (data) => {
      try {
        if (stopped) return
        if (data?.path && data.path !== 'INBOX') return
        const count = Number(data?.count) || 0
        const prev = Number(data?.prevCount) || 0
        if (count <= prev) return
        logger.log?.(`[email-watcher] new mail user=${userId} count=${count} prev=${prev}`)
        if (state.pending) clearTimeout(state.pending)
        state.pending = setTimeout(() => {
          state.pending = null
          runCheck(userId, count).catch(() => {})
        }, DEBOUNCE_MS)
        state.pending.unref?.()
      } catch (err) {
        logger.warn?.('[email-watcher] exists handler error', err?.message || err)
      }
    })
    client.on('error', (err) => logger.warn?.('[email-watcher] connection error', userId, err?.message || err))
    client.on('close', () => {
      if (state.client === client) state.client = null
      state.connecting = false
    })
    try {
      await client.connect()
      const box = await client.mailboxOpen('INBOX')
      state.client = client
      state.connecting = false
      logger.log?.(`[email-watcher] connected user=${userId} inbox=${Number(box?.exists) || 0}`)
    } catch (err) {
      state.connecting = false
      logger.warn?.('[email-watcher] connect failed', userId, err?.message || err)
      try { client.close() } catch {}
    }
  }

  function sweep() {
    if (stopped) return
    for (const user of auth.users || []) connectUser(user.id).catch(() => {})
  }

  return {
    start() {
      stopped = false
      sweep()
      sweepTimer = setInterval(sweep, SWEEP_MS)
      sweepTimer.unref?.()
    },
    stop() {
      stopped = true
      if (sweepTimer) clearInterval(sweepTimer)
      sweepTimer = null
      for (const state of conns.values()) {
        if (state.pending) clearTimeout(state.pending)
        try { state.client?.logout?.() } catch {}
        try { state.client?.close?.() } catch {}
      }
      conns.clear()
    },
  }
}

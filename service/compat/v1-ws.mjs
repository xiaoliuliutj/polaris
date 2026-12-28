/**
 * /ws：Jarvis App 前端 WebSocket 通道
 *
 * 连接：/ws?token=<token>&device=<deviceId>（浏览器 WebSocket 不能带 header，token 放 query）
 * 事件名照 Jarvis App：hello / turn_status / approval_request / assistant / error
 *
 * 数据来源：进程内订阅 EventHub（events.on），把 Polaris 的 turn.* / tool.* / text.delta /
 * approval.request 翻译成 v1 事件；前端发消息、审批决策走 REST（/api/v1/*），WS 只负责推。
 * 额外转发 assistant.message、delivery / task.* 事件（/app/ 前端忽略未知类型，安卓原生端靠它们发系统通知）。
 * 不注册进 EventHub 的 clients 集合；订阅者计入 hasClients，离线投递补发仍生效。
 */
import { newId } from '../../packages/shared/ids.mjs'
import { mapApproval, shortText } from './v1-shared.mjs'

export function attachV1Channel({ conn, req, auth, events, runStore, approvals, subagent = null }) {
  let url
  try {
    url = new URL(req.url || '/', 'http://localhost')
  } catch {
    conn.close(1008)
    return
  }
  const token = url.searchParams.get('token') || ''
  const user = token ? auth.getUserByToken(token) : null
  if (!user) {
    // 4401：前端收到后直接判定登录失效，弹出登录页
    conn.close(4401)
    return
  }

  const clientId = newId('app')
  let closed = false
  const send = (msg) => {
    if (closed) return
    try { conn.send(JSON.stringify(msg)) } catch {}
  }
  const sendStatus = (state, extra = {}) => send({ type: 'turn_status', state, ...extra })

  // 每个 run 只发一次「整理回复中」，避免每个 delta 都刷状态
  const writingSent = new Set()

  // 服务端发出的媒体消息（语音回复 / 工具生成的图片、语音、视频）→ App 的 file 事件
  const sendFileEvent = (att, timestamp) => {
    if (!att?.id) return
    const kind = att.kind || (String(att.mime || '').startsWith('image/') ? 'image'
      : String(att.mime || '').startsWith('video/') ? 'video'
        : String(att.mime || '').startsWith('audio/') ? 'audio' : 'file')
    send({
      type: 'file',
      id: att.id,
      fileName: att.fileName || '文件',
      mime: att.mime || '',
      kind,
      isImage: kind === 'image',
      size: att.size || 0,
      url: `/api/v1/media/${encodeURIComponent(att.id)}?token=${encodeURIComponent(token)}`,
      timestamp: timestamp || new Date().toISOString(),
    })
  }

  const onEvent = (ev) => {
    if (!ev || !ev.type) return
    switch (ev.type) {
      case 'turn.started':
        send({ type: 'turn_status', state: 'thinking', since: ev.ts || Date.now() })
        break
      case 'tool.call':
        send({ type: 'turn_status', state: 'tool', tool: ev.name || '' })
        break
      case 'tool.result':
        send({ type: 'turn_status', state: 'thinking' })
        break
      case 'text.delta':
        if (ev.runId && !writingSent.has(ev.runId)) {
          writingSent.add(ev.runId)
          send({ type: 'turn_status', state: 'writing' })
        }
        break
      case 'approval.request':
        if (ev.approval) send({ type: 'approval_request', approval: mapApproval(ev.approval) })
        break
      case 'context.updated':
        if (ev.context) send({ type: 'context', context: ev.context })
        break
      case 'voice.reply':
      case 'media.delivered': {
        // 语音回复 / 工具生成的图片·语音·视频：照 Jarvis App 的 file 事件推一条文件消息
        sendFileEvent(ev.attachment, ev.timestamp)
        break
      }
      case 'turn.finished': {
        writingSent.delete(ev.runId)
        const message = ev.message
        if (message && String(message.text || '').trim()) {
          const run = ev.runId && runStore ? runStore.get(user.id, ev.runId) : null
          const out = { type: 'assistant', id: message.id, text: message.text, timestamp: message.timestamp }
          if (run?.source === 'cron') {
            out.tag = 'cron'
            out.cronSummary = shortText(run.instruction, 30)
          }
          send(out)
        }
        sendStatus('done')
        break
      }
      case 'turn.failed': {
        writingSent.delete(ev.runId)
        const error = ev.error || {}
        const text = `回合失败：${error.code || 'ERROR'} ${error.message || ''}`.trim()
        send({ type: 'error', text })
        sendStatus('done')
        break
      }
      case 'assistant.message': {
        const message = ev.message
        if (message && String(message.text || '').trim()) {
          send({ type: 'assistant', id: message.id, text: message.text, timestamp: message.timestamp })
        }
        break
      }
      // 通知类事件：/app/ 前端会忽略未知类型；安卓原生端用它们发系统通知
      case 'delivery':
        if (ev.delivery) send({ type: 'delivery', delivery: ev.delivery })
        break
      case 'task.created':
      case 'task.running':
      case 'task.finished':
      case 'task.failed':
      case 'task.cancelled':
        if (ev.task) send({ type: ev.type, task: ev.task })
        break
      case 'subagent.task.updated':
        if (ev.task) send({ type: 'subagent_task', task: ev.task })
        break
      default:
        break
    }
  }

  events.on(user.id, onEvent)
  conn.on('close', () => {
    closed = true
    events.off(user.id, onEvent)
  })

  conn.on('message', (text) => {
    let msg
    try { msg = JSON.parse(text) } catch { return }
    if (!msg || !msg.type) return
    if (msg.type === 'ping') return send({ type: 'pong' })
    // 其余请求（发消息、审批决策）前端走 REST，这里不接
  })

  send({ type: 'hello', clientId, owner: user.role === 'owner' })
  // 连上时补发当前运行中的子代理任务（App 顶部运行中标志用）
  if (subagent?.active) {
    try { send({ type: 'subagent_status', active: subagent.active(user.id) }) } catch {}
  }

  // 连上时补发未决审批（前端 hello 后也会 REST 拉一次，这里让弹窗出现得更快）
  if (approvals?.list) {
    for (const rec of approvals.list(user.id)) {
      send({ type: 'approval_request', approval: mapApproval(rec) })
    }
  }
}

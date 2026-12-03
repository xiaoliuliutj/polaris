/**
 * /ws/client：控制器通道
 *
 * 认证：首条消息 { type:'auth', token }
 * 业务：chat.send / message.since / session.current / device.list / command / exec.*
 * 事件：turn.* / text.delta / tool.* / device_list
 */
import { ERROR_CODES, errorEnvelope, makeError } from '../../packages/shared/errors.mjs'
import { PROTOCOL_VERSION, MSG } from '../../packages/shared/protocol.mjs'
import { DEFAULT_SESSION_ID } from '../core/session-store.mjs'
import { newId } from '../../packages/shared/ids.mjs'

const AUTH_TIMEOUT_MS = 5000

export function attachClientChannel({ conn, auth, events, sessions, devices, conversation, config, scheduler, approvals, runtime }) {
  let authed = false
  let user = null
  const clientId = newId('cli')

  const timer = setTimeout(() => {
    if (!authed) conn.close()
  }, AUTH_TIMEOUT_MS)

  const send = (type, data = {}) => {
    try { conn.send(JSON.stringify({ type, ...data, ts: Date.now() })) } catch {}
  }

  const sendError = (err, extra = {}) => {
    send(MSG.ERROR, { ...extra, error: errorEnvelope(err).error })
  }

  conn.on('message', async (text) => {
    let msg
    try { msg = JSON.parse(text) } catch { return }

    if (!authed) {
      if (msg.type !== MSG.AUTH || !msg.token) {
        send(MSG.AUTH_ERROR, { error: 'AUTH_REQUIRED' })
        conn.close()
        return
      }
      user = auth.getUserByToken(msg.token)
      if (!user) {
        send(MSG.AUTH_ERROR, { error: 'BAD_SESSION_TOKEN' })
        conn.close()
        return
      }
      authed = true
      clearTimeout(timer)
      events.add(user.id, conn)
      send(MSG.AUTH_OK, {
        userId: user.id,
        username: user.username,
        role: user.role,
        protocol: PROTOCOL_VERSION,
        minSupportedProtocol: config.compat.minSupportedProtocol,
      })
      send('welcome', {
        server: 'tianshu',
        protocol: PROTOCOL_VERSION,
        minSupportedProtocol: config.compat.minSupportedProtocol,
        clientId,
      })
      send(MSG.DEVICE_LIST, { devices: devices.list(user.id) })
      const meta = sessions.get(user.id, DEFAULT_SESSION_ID)
      const messages = sessions.history(user.id, DEFAULT_SESSION_ID, { limit: 80 })
      send(MSG.SESSION_CURRENT, { session: meta, messages })
      scheduler?.flush(user.id)
      return
    }

    try {
      switch (msg.type) {
        case 'client_hello': {
          const version = Number(msg.protocol) || PROTOCOL_VERSION
          const min = config.compat.minSupportedProtocol
          if (version < min || version > PROTOCOL_VERSION) {
            send(MSG.ERROR, {
              error: {
                code: 'PROTOCOL_UNSUPPORTED',
                message: version < min ? '客户端版本过旧，请升级' : '服务端版本过旧，请先升级服务端',
                details: {
                  clientProtocol: version,
                  serverMin: min,
                  serverMax: PROTOCOL_VERSION,
                  reason: version < min ? 'CLIENT_TOO_OLD' : 'CLIENT_TOO_NEW',
                },
                retryable: false,
              },
            })
            conn.close()
            return
          }
          return send(MSG.HELLO_ACK, {
            clientId,
            server: 'tianshu',
            protocol: PROTOCOL_VERSION,
            minSupportedProtocol: min,
          })
        }

        case 'ping':
          return send('pong', { requestId: msg.requestId })

        case MSG.CHAT_SEND: {
          if (runtime?.draining) throw makeError(ERROR_CODES.SESSION_BUSY, '服务正在重启，请稍后再试')
          const textValue = String(msg.text || '').trim()
          if (!textValue) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '消息不能为空')
          const sessionId = msg.sessionId || DEFAULT_SESSION_ID
          send(MSG.CHAT_ACK, {
            requestId: msg.requestId || null,
            messageId: msg.messageId || null,
            sessionId,
            accepted: true,
          })
          conversation.runTurn({
            userId: user.id,
            sessionId,
            text: msg.text,
            messageId: msg.messageId,
            sourceDevice: msg.sourceDevice,
            channel: 'client',
          }).catch((err) => {
            sendError(err, { requestId: msg.requestId || null, sessionId })
          })
          return
        }

        case MSG.MESSAGE_SINCE: {
          const sessionId = msg.sessionId || DEFAULT_SESSION_ID
          const messages = sessions.since(user.id, sessionId, Number(msg.lastSeq || 0), 200)
          return send(MSG.MESSAGE_PAGE, {
            requestId: msg.requestId || null,
            sessionId,
            messages,
            lastSeq: messages.length ? messages[messages.length - 1].seq : Number(msg.lastSeq || 0),
          })
        }

        case MSG.SESSION_CURRENT: {
          const sessionId = msg.sessionId || DEFAULT_SESSION_ID
          const meta = sessions.get(user.id, sessionId)
          const messages = sessions.history(user.id, sessionId, { limit: 80 })
          return send(MSG.SESSION_STATE, { requestId: msg.requestId || null, session: meta, messages })
        }

        case 'session.set_default_device': {
          const sessionId = msg.sessionId || DEFAULT_SESSION_ID
          const meta = sessions.updateMeta(user.id, sessionId, { defaultDeviceId: msg.deviceId || null })
          return send(MSG.SESSION_STATE, { requestId: msg.requestId || null, session: meta })
        }

        case MSG.DEVICE_LIST:
          return send(MSG.DEVICE_LIST, { requestId: msg.requestId || null, devices: devices.list(user.id) })

        case MSG.APPROVAL_DECISION: {
          const record = approvals?.decide(user.id, msg.approvalId, !!msg.approve)
          if (!record) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '审批不存在或已处理')
          return send(MSG.APPROVAL_DECISION, { requestId: msg.requestId || null, approval: record })
        }

        // 兼容旧 CLI：直接调用设备工具
        case 'command': {
          const { callId, tool, args, target } = msg
          if (!callId || !tool) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '缺少 callId/tool')
          try {
            const data = await devices.call(user.id, tool, args || {}, { target: target || null })
            send('command_result', { callId, ok: true, data })
          } catch (err) {
            send('command_result', { callId, ok: false, error: errorEnvelope(err).error })
          }
          return
        }

        case MSG.EXEC_START: {
          try {
            const result = devices.execStart(user.id, msg, conn)
            send(MSG.EXEC_STARTED, { requestId: msg.requestId || null, ...result })
          } catch (err) {
            send(MSG.EXEC_EXIT, { execId: null, error: errorEnvelope(err).error })
          }
          return
        }

        case MSG.EXEC_WRITE:
        case MSG.EXEC_CANCEL:
        case MSG.EXEC_STATUS:
          devices.execControl(user.id, msg)
          return

        default:
          return sendError(makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, `未知消息类型：${msg.type}`))
      }
    } catch (err) {
      sendError(err, { requestId: msg.requestId || null })
    }
  })

  conn.on('close', () => {
    clearTimeout(timer)
    if (user) {
      events.remove(user.id, conn)
      devices.failForClient(conn)
    }
  })
}

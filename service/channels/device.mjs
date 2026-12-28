/**
 * /ws/device：设备通道
 *
 * 认证：首条消息 { type:'auth', token: 设备令牌 }
 * 握手：{ type:'hello', deviceId, name, caps, protocol }
 * 工具：call → result
 * 执行：exec.start / exec.* → exec.stdout/stderr/exit
 * 事件：device_event（手机端通知监听 / 短信到达等主动上报）→ onDeviceEvent 回调
 */
import { PROTOCOL_VERSION, MSG } from '../../packages/shared/protocol.mjs'

const AUTH_TIMEOUT_MS = 5000

export function attachDeviceChannel({ conn, auth, devices, events, config, onDeviceEvent = null, onCodeMessage = null, onCodeHello = null }) {
  let authed = false
  let deviceId = null
  let userId = null

  const timer = setTimeout(() => {
    if (!authed) conn.close()
  }, AUTH_TIMEOUT_MS)

  const send = (type, data = {}) => {
    try { conn.send(JSON.stringify({ type, ...data })) } catch {}
  }

  conn.on('message', (text) => {
    let msg
    try { msg = JSON.parse(text) } catch { return }

    if (!authed) {
      if (msg.type !== MSG.AUTH || !msg.token) {
        send(MSG.AUTH_ERROR, { error: 'AUTH_REQUIRED' })
        conn.close()
        return
      }
      const record = auth.findDeviceByToken(msg.token)
      if (!record) {
        send(MSG.AUTH_ERROR, { error: 'BAD_DEVICE_TOKEN' })
        conn.close()
        return
      }
      authed = true
      clearTimeout(timer)
      userId = record.userId
      deviceId = record.deviceId
      send(MSG.AUTH_OK, { userId, deviceId })
      return
    }

    if (msg.type === MSG.HELLO) {
      if (String(msg.deviceId || '') !== deviceId) {
        send(MSG.ERROR, { error: 'DEVICE_ID_MISMATCH' })
        return
      }
      const version = Number(msg.protocol) || PROTOCOL_VERSION
      const min = config.compat.minSupportedProtocol
      if (version < min || version > PROTOCOL_VERSION) {
        send(MSG.ERROR, {
          error: {
            code: 'PROTOCOL_UNSUPPORTED',
            message: version < min ? '设备版本过旧，请升级 Tianji' : '服务端版本过旧，请先升级',
            details: { deviceProtocol: version, serverMin: min, serverMax: PROTOCOL_VERSION },
          },
        })
        conn.close()
        return
      }
      devices.register(conn, {
        userId,
        deviceId,
        name: msg.name || deviceId,
        caps: msg.caps || [],
        platform: msg.platform || '',
        workspaceId: msg.workspaceId || msg.workspace?.id || null,
        workspaceName: msg.workspaceName || msg.workspace?.name || '',
      })
      auth.touchDevice(userId, deviceId)
      send(MSG.HELLO_ACK, {
        deviceId,
        server: 'tianshu',
        protocol: PROTOCOL_VERSION,
        minSupportedProtocol: min,
      })
      events.emit(userId, MSG.DEVICE_LIST, { devices: devices.list(userId) })
      try { onCodeHello?.({ userId, deviceId, caps: Array.isArray(msg.caps) ? msg.caps : [] }) } catch {}
      return
    }

    // 代码通道（PC code worker）：统一信封 { v:1, id, type, ts, payload }
    if (typeof msg.type === 'string' && msg.type.startsWith('code.')) {
      devices.touch(conn)
      if (typeof onCodeMessage === 'function') {
        try { onCodeMessage({ userId, deviceId, msg }) } catch (err) { console.error('[device] code message handler error:', err?.message || err) }
      }
      return
    }

    if (msg.type === MSG.HEARTBEAT) {
      devices.touch(conn)
      auth.touchDevice(userId, deviceId)
      send(MSG.HEARTBEAT_ACK, { ts: Date.now() })
      return
    }

    if (msg.type === MSG.RESULT) {
      devices.handleResult(conn, msg)
      return
    }

    // 设备主动上报的事件（通知监听 / 短信到达等）：{ type:'device_event', kind, app, package, title, text, at }
    if (msg.type === MSG.DEVICE_EVENT) {
      try {
        devices.touch(conn)
        if (typeof onDeviceEvent === 'function') {
          const event = {
            id: String(msg.id || ''),
            kind: String(msg.kind || ''),
            package: String(msg.package || ''),
            app: String(msg.app || ''),
            title: String(msg.title || '').slice(0, 200),
            text: String(msg.text || '').slice(0, 2000),
            at: Number(msg.at) || Date.now(),
          }
          if (event.kind) onDeviceEvent({ userId, deviceId, event })
        }
      } catch {}
      return
    }

    if (
      msg.type === MSG.EXEC_STARTED ||
      msg.type === MSG.EXEC_STDOUT ||
      msg.type === MSG.EXEC_STDERR ||
      msg.type === MSG.EXEC_EXIT ||
      msg.type === MSG.EXEC_STATUS
    ) {
      devices.handleExecEvent(conn, msg)
    }
  })

  conn.on('close', () => {
    clearTimeout(timer)
    if (authed) {
      devices.unregister(conn)
      events.emit(userId, MSG.DEVICE_LIST, { devices: devices.list(userId) })
    }
  })
}

/**
 * Tianshu → Supervisor 控制连接
 *
 * 服务启动后主动连 supervisor 的本地 socket，发送 hello，接收：
 *   - svc.drain   软排空：停止新回合，等待 activeRuns 到 0 或超时
 *   - svc.status  状态快照
 *
 * 没有 POLARIS_CONTROL_SOCKET（独立运行/测试）时静默跳过。
 */
import net from 'node:net'
import { PROTOCOL_VERSION } from '../packages/shared/protocol.mjs'

export function connectControl({ config, version, startedAt, getStatus, onDrain, logger = console }) {
  const socketPath = process.env.POLARIS_CONTROL_SOCKET
  if (!socketPath) return { close() {} }

  let socket = null
  let stopped = false
  let reconnectTimer = null
  let heartbeatTimer = null

  function send(obj) {
    try {
      if (socket?.writable) socket.write(JSON.stringify(obj) + '\n')
    } catch {}
  }

  function startHeartbeat() {
    clearInterval(heartbeatTimer)
    heartbeatTimer = setInterval(() => {
      const status = getStatus?.() || {}
      send({
        type: 'svc.heartbeat',
        pid: process.pid,
        activeRuns: status.activeRuns ?? 0,
        draining: !!status.draining,
        ts: Date.now(),
      })
    }, 5000)
    heartbeatTimer.unref?.()
  }

  function connect() {
    if (stopped) return
    socket = net.createConnection(socketPath)
    let buffer = ''

    socket.on('connect', () => {
      logger.log?.('[control] connected to supervisor', socketPath)
      send({
        type: 'svc.hello',
        pid: process.pid,
        version,
        protocol: PROTOCOL_VERSION,
        startedAt: new Date(startedAt).toISOString(),
      })
      startHeartbeat()
    })

    socket.on('data', async (chunk) => {
      buffer += chunk.toString('utf8')
      while (true) {
        const index = buffer.indexOf('\n')
        if (index < 0) break
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }

        if (msg.type === 'svc.hello_ack') continue
        if (msg.type !== 'svc.request') continue

        try {
          let data
          if (msg.method === 'svc.status') {
            data = getStatus?.() || {}
          } else if (msg.method === 'svc.drain') {
            data = await onDrain?.(Number(msg.params?.deadlineMs) || 60000)
          } else {
            throw new Error('unknown_method')
          }
          send({ type: 'svc.response', id: msg.id, ok: true, data })
        } catch (err) {
          send({ type: 'svc.response', id: msg.id, ok: false, error: err.message })
        }
      }
    })

    socket.on('close', () => {
      clearInterval(heartbeatTimer)
      socket = null
      if (stopped) return
      reconnectTimer = setTimeout(connect, 2000)
      reconnectTimer.unref?.()
    })
    socket.on('error', () => {})
  }

  connect()

  return {
    close() {
      stopped = true
      clearTimeout(reconnectTimer)
      clearInterval(heartbeatTimer)
      try { socket?.destroy() } catch {}
      socket = null
    },
  }
}

/**
 * Tianshu（云端服务，初步构建）
 *
 * HTTP：
 *   GET  /health                      supervisor 健康检查（无敏感信息）
 *   POST /api/setup                   首次初始化 owner（仅本机）
 *   POST /api/login / POST /api/logout / GET /api/me
 *   POST /api/pair/init               设备发起配对（返回配对码）
 *   GET  /api/pair/status?pairId=...  设备轮询配对状态
 *   POST /api/pair/claim              用户批准配对（登录态）
 *   GET  /api/devices                 当前用户的设备列表
 *
 * WS：
 *   /ws/device   设备通道（首条消息必须是 auth，携带设备令牌）
 *   /ws/client   控制器通道（首条消息必须是 auth，携带会话令牌）
 *
 * 两类业务通道：
 *   - 工具：command → call → result → command_result
 *   - 执行：exec.start → exec.started/stdout/stderr/exit → 控制器
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { attachWebSocket } from './ws-server.mjs'
import { AuthStore } from './auth.mjs'

const HOST = process.env.HOST || '127.0.0.1'
const PORT = Number(process.env.PORT || 17780)
const ROOT = path.dirname(import.meta.dirname)
const DATA = path.resolve(ROOT, process.env.POLARIS_DATA || 'data')
const PROTOCOL_VERSION = 1
const CALL_TIMEOUT_MS = 15000
const AUTH_TIMEOUT_MS = 5000

let version = '0.0.0'
try {
  version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
} catch {}

const auth = new AuthStore(DATA)
const startedAt = Date.now()
const devices = new Map() // deviceId -> { id, name, caps, ws, userId, lastSeen }
const clients = new Set()
const pending = new Map() // callId -> { client, timer, tool, deviceId }
const execs = new Map() // execId -> { client, deviceId, ws }

function send(ws, obj) {
  try {
    ws.send(JSON.stringify(obj))
  } catch {}
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}) } catch { resolve({}) }
    })
  })
}

function bearerToken(req) {
  const h = req.headers['authorization'] || ''
  const m = /^Bearer\s+(.+)$/i.exec(h)
  return m ? m[1].trim() : null
}

function requireUser(req, res) {
  const token = bearerToken(req)
  const user = token ? auth.getUserByToken(token) : null
  if (!user) {
    sendJson(res, 401, { ok: false, error: 'UNAUTHORIZED' })
    return null
  }
  return user
}

function deviceList(userId = null) {
  return [...devices.values()]
    .filter((d) => !userId || d.userId === userId)
    .map((d) => ({ id: d.id, name: d.name, caps: d.caps, online: true, lastSeen: d.lastSeen }))
}

function broadcastDevices(userId) {
  const msg = { type: 'device_list', devices: deviceList(userId) }
  for (const c of clients) {
    if (!userId || c.userId === userId) send(c, msg)
  }
}

function failPendingForDevice(deviceId, reason) {
  for (const [callId, p] of pending) {
    if (p.deviceId !== deviceId) continue
    clearTimeout(p.timer)
    pending.delete(callId)
    send(p.client, { type: 'command_result', callId, ok: false, error: reason })
  }
}

function failExecsForDevice(deviceId, reason) {
  for (const [execId, e] of execs) {
    if (e.deviceId !== deviceId) continue
    execs.delete(execId)
    send(e.client, { type: 'exec.exit', execId, error: reason })
  }
}

function cancelExecsForClient(client) {
  for (const [execId, e] of execs) {
    if (e.client !== client) continue
    send(e.ws, { type: 'exec.cancel', execId })
    execs.delete(execId)
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
  const route = `${req.method} ${url.pathname}`

  try {
    if (route === 'GET /health') {
      return sendJson(res, 200, {
        ok: true,
        name: 'tianshu',
        version,
        pid: process.pid,
        uptime: Math.round((Date.now() - startedAt) / 1000),
        devices: devices.size,
        activeExecs: execs.size,
      })
    }

    if (route === 'POST /api/setup') {
      if (auth.hasUsers()) return sendJson(res, 403, { ok: false, error: 'ALREADY_INITIALIZED' })
      const ip = req.socket.remoteAddress || ''
      if (!(ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1')) {
        return sendJson(res, 403, { ok: false, error: 'SETUP_LOCALHOST_ONLY' })
      }
      const { username, password } = await readBody(req)
      const user = auth.createUser(username, password, 'owner')
      const token = auth.createSession(user.id)
      return sendJson(res, 200, { ok: true, token, user: { id: user.id, username: user.username, role: user.role } })
    }

    if (route === 'POST /api/login') {
      const { username, password } = await readBody(req)
      const user = auth.verifyUser(String(username || ''), String(password || ''))
      if (!user) return sendJson(res, 401, { ok: false, error: 'BAD_CREDENTIALS' })
      const token = auth.createSession(user.id)
      return sendJson(res, 200, { ok: true, token, user: { id: user.id, username: user.username, role: user.role } })
    }

    if (route === 'POST /api/logout') {
      const token = bearerToken(req)
      if (token) auth.revokeSession(token)
      return sendJson(res, 200, { ok: true })
    }

    if (route === 'GET /api/me') {
      const user = requireUser(req, res)
      if (!user) return
      return sendJson(res, 200, { ok: true, user: { id: user.id, username: user.username, role: user.role } })
    }

    if (route === 'POST /api/pair/init') {
      const { name, platform } = await readBody(req)
      const pairing = auth.createPairing({ name, platform })
      return sendJson(res, 200, { ok: true, ...pairing })
    }

    if (route === 'GET /api/pair/status') {
      const pairId = url.searchParams.get('pairId')
      if (!pairId) return sendJson(res, 400, { ok: false, error: 'MISSING_PAIR_ID' })
      return sendJson(res, 200, { ok: true, ...auth.getPairingStatus(pairId) })
    }

    if (route === 'POST /api/pair/claim') {
      const user = requireUser(req, res)
      if (!user) return
      const { code } = await readBody(req)
      const result = auth.claimPairing(code, user.id)
      if (!result.ok) return sendJson(res, 400, result)
      return sendJson(res, 200, result)
    }

    if (route === 'GET /api/devices') {
      const user = requireUser(req, res)
      if (!user) return
      return sendJson(res, 200, { ok: true, devices: auth.listDevices(user.id) })
    }

    sendJson(res, 404, { ok: false, error: 'not_found' })
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message })
  }
})

// ---- 设备通道 ----
attachWebSocket(server, { path: '/ws/device' }, (conn) => {
  conn.userId = null
  conn.deviceId = null
  let authed = false

  const timer = setTimeout(() => {
    if (!authed) conn.close()
  }, AUTH_TIMEOUT_MS)

  conn.on('message', (text) => {
    let msg
    try { msg = JSON.parse(text) } catch { return }

    if (!authed) {
      if (msg.type !== 'auth' || !msg.token) {
        send(conn, { type: 'auth_error', error: 'AUTH_REQUIRED' })
        conn.close()
        return
      }
      const record = auth.findDeviceByToken(msg.token)
      if (!record) {
        send(conn, { type: 'auth_error', error: 'BAD_DEVICE_TOKEN' })
        conn.close()
        return
      }
      authed = true
      clearTimeout(timer)
      conn.userId = record.userId
      conn.deviceId = record.deviceId
      send(conn, { type: 'auth_ok', userId: record.userId, deviceId: record.deviceId })
      return
    }

    if (msg.type === 'hello') {
      const id = String(msg.deviceId || '').trim()
      if (!id || id !== conn.deviceId) {
        send(conn, { type: 'error', error: 'DEVICE_ID_MISMATCH' })
        return
      }
      devices.set(id, {
        id,
        name: msg.name || id,
        caps: Array.isArray(msg.caps) ? msg.caps : [],
        ws: conn,
        userId: conn.userId,
        lastSeen: Date.now(),
      })
      auth.touchDevice(conn.userId, conn.deviceId)
      send(conn, { type: 'hello_ack', deviceId: id, server: 'tianshu', protocol: PROTOCOL_VERSION })
      console.log('[tianshu] device online:', id, 'user=', conn.userId, 'caps=', JSON.stringify(msg.caps || []))
      broadcastDevices(conn.userId)
      return
    }

    if (msg.type === 'heartbeat') {
      for (const d of devices.values()) {
        if (d.ws === conn) d.lastSeen = Date.now()
      }
      send(conn, { type: 'heartbeat_ack', ts: Date.now() })
      return
    }

    if (msg.type === 'result') {
      const p = pending.get(msg.callId)
      if (!p) return
      clearTimeout(p.timer)
      pending.delete(msg.callId)
      send(p.client, {
        type: 'command_result',
        callId: msg.callId,
        ok: !!msg.ok,
        data: msg.data,
        error: msg.error,
      })
      return
    }

    if (
      msg.type === 'exec.started' ||
      msg.type === 'exec.stdout' ||
      msg.type === 'exec.stderr' ||
      msg.type === 'exec.exit' ||
      msg.type === 'exec.status'
    ) {
      const e = execs.get(msg.execId)
      if (!e) return
      send(e.client, msg)
      if (msg.type === 'exec.exit') execs.delete(msg.execId)
      return
    }
  })

  conn.on('close', () => {
    clearTimeout(timer)
    let removedId = null
    for (const [id, d] of devices) {
      if (d.ws === conn) {
        devices.delete(id)
        removedId = id
      }
    }
    if (removedId) {
      console.log('[tianshu] device offline:', removedId)
      failPendingForDevice(removedId, 'DEVICE_OFFLINE')
      failExecsForDevice(removedId, 'DEVICE_OFFLINE')
      broadcastDevices(conn.userId)
    }
  })
})

// ---- 控制器通道 ----
attachWebSocket(server, { path: '/ws/client' }, (conn) => {
  conn.userId = null
  let authed = false

  const timer = setTimeout(() => {
    if (!authed) conn.close()
  }, AUTH_TIMEOUT_MS)

  conn.on('message', (text) => {
    let msg
    try { msg = JSON.parse(text) } catch { return }

    if (!authed) {
      if (msg.type !== 'auth' || !msg.token) {
        send(conn, { type: 'auth_error', error: 'AUTH_REQUIRED' })
        conn.close()
        return
      }
      const user = auth.getUserByToken(msg.token)
      if (!user) {
        send(conn, { type: 'auth_error', error: 'BAD_SESSION_TOKEN' })
        conn.close()
        return
      }
      authed = true
      clearTimeout(timer)
      conn.userId = user.id
      clients.add(conn)
      send(conn, { type: 'auth_ok', userId: user.id, username: user.username })
      send(conn, { type: 'welcome', server: 'tianshu', protocol: PROTOCOL_VERSION })
      send(conn, { type: 'device_list', devices: deviceList(user.id) })
      return
    }

    if (msg.type === 'client_hello') {
      send(conn, { type: 'hello_ack', clientId: msg.clientId || 'anonymous', server: 'tianshu', protocol: PROTOCOL_VERSION })
      send(conn, { type: 'device_list', devices: deviceList(conn.userId) })
      return
    }

    if (msg.type === 'list_devices') {
      send(conn, { type: 'device_list', devices: deviceList(conn.userId) })
      return
    }

    if (msg.type === 'command') {
      const { callId, tool, args, target } = msg
      if (!callId || !tool) {
        send(conn, { type: 'command_result', callId, ok: false, error: 'BAD_COMMAND' })
        return
      }
      let candidates = [...devices.values()].filter((d) => d.userId === conn.userId && d.caps.includes(tool))
      if (target) candidates = candidates.filter((d) => d.id === target)
      const dev = candidates[0]
      if (!dev) {
        send(conn, {
          type: 'command_result',
          callId,
          ok: false,
          error: target ? 'DEVICE_OFFLINE' : 'NO_DEVICE_WITH_CAPABILITY',
        })
        return
      }
      const timer2 = setTimeout(() => {
        if (!pending.has(callId)) return
        pending.delete(callId)
        send(conn, { type: 'command_result', callId, ok: false, error: 'TIMEOUT' })
      }, CALL_TIMEOUT_MS)
      pending.set(callId, { client: conn, timer: timer2, tool, deviceId: dev.id })
      console.log('[tianshu] route', tool, '->', dev.id, 'callId=', callId)
      send(dev.ws, { type: 'call', callId, tool, args: args || {} })
      return
    }

    if (msg.type === 'exec.start') {
      let candidates = [...devices.values()].filter((d) => d.userId === conn.userId && d.caps.includes('exec'))
      if (msg.target) candidates = candidates.filter((d) => d.id === msg.target)
      const dev = candidates[0]
      if (!dev) {
        send(conn, { type: 'exec.exit', execId: null, error: msg.target ? 'DEVICE_OFFLINE' : 'NO_DEVICE_WITH_EXEC' })
        return
      }
      const execId = crypto.randomUUID()
      execs.set(execId, { client: conn, deviceId: dev.id, ws: dev.ws })
      console.log('[tianshu] exec.start ->', dev.id, 'execId=', execId, JSON.stringify(msg.cmd))
      send(dev.ws, { type: 'exec.start', execId, cmd: msg.cmd, cwd: msg.cwd, timeoutMs: msg.timeoutMs })
      return
    }

    if (msg.type === 'exec.write' || msg.type === 'exec.cancel' || msg.type === 'exec.status') {
      const e = execs.get(msg.execId)
      if (!e) {
        if (msg.type === 'exec.status') {
          send(conn, { type: 'exec.status', execId: msg.execId, running: false, error: 'NOT_FOUND' })
        }
        return
      }
      send(e.ws, msg)
      return
    }
  })

  conn.on('close', () => {
    clearTimeout(timer)
    cancelExecsForClient(conn)
    clients.delete(conn)
  })
})

server.listen(PORT, HOST, () => {
  console.log(`[tianshu] listening on ${HOST}:${PORT} version=${version} pid=${process.pid}`)
  if (!auth.hasUsers()) {
    console.log('[tianshu] 尚未初始化：请先 POST /api/setup（仅本机）创建 owner')
  }
})

function shutdown() {
  console.log('[tianshu] shutting down')
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 3000).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

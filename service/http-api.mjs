/**
 * Tianshu HTTP API（REST 只做门禁与非实时）
 *
 * 路由集中在这里，业务细节在 core/*。
 */
import { ERROR_CODES, errorEnvelope, okEnvelope, makeError } from '../packages/shared/errors.mjs'
import { PROTOCOL_VERSION } from '../packages/shared/protocol.mjs'
import { DEFAULT_SESSION_ID } from './core/session-store.mjs'

function sendJson(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 2 * 1024 * 1024) {
        reject(makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '请求体过大'))
        req.destroy()
      }
    })
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}) }
      catch { reject(makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '请求体不是合法 JSON')) }
    })
    req.on('error', reject)
  })
}

function bearerToken(req) {
  const h = req.headers.authorization || ''
  const m = /^Bearer\s+(.+)$/i.exec(h)
  return m ? m[1].trim() : null
}

function isLocal(req) {
  const ip = req.socket.remoteAddress || ''
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
}

export function createHttpHandler({
  config,
  version,
  startedAt,
  auth,
  sessions,
  memory,
  conversation,
  devices,
}) {
  return async function handler(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    const route = `${req.method} ${url.pathname}`

    const requireUser = () => {
      const token = bearerToken(req)
      const user = token ? auth.getUserByToken(token) : null
      if (!user) throw makeError(ERROR_CODES.AUTH_UNAUTHENTICATED, '未登录或令牌失效')
      return user
    }

    try {
      if (route === 'GET /health') {
        return sendJson(res, 200, {
          ok: true,
          name: 'tianshu',
          version,
          protocol: PROTOCOL_VERSION,
          pid: process.pid,
          uptime: Math.round((Date.now() - startedAt) / 1000),
          devices: devices.stats(),
          clients: undefined,
        })
      }

      if (route === 'GET /api/version') {
        return sendJson(res, 200, {
          ok: true,
          protocol: PROTOCOL_VERSION,
          minSupportedProtocol: config.compat.minSupportedProtocol,
          service: version,
        })
      }

      if (route === 'POST /api/setup') {
        if (auth.hasUsers()) throw makeError(ERROR_CODES.AUTH_ALREADY_INITIALIZED, '已初始化')
        if (!isLocal(req)) throw makeError(ERROR_CODES.AUTH_SETUP_LOCALHOST_ONLY, 'setup 只允许本机调用')
        const { username, password } = await readBody(req)
        const user = auth.createUser(username, password, 'owner')
        const token = auth.createSession(user.id)
        return sendJson(res, 200, okEnvelope({
          token,
          user: { id: user.id, username: user.username, role: user.role },
        }))
      }

      if (route === 'POST /api/login') {
        const { username, password } = await readBody(req)
        const user = auth.verifyUser(String(username || ''), String(password || ''))
        if (!user) throw makeError(ERROR_CODES.AUTH_BAD_CREDENTIALS, '账号或密码错误')
        const token = auth.createSession(user.id)
        return sendJson(res, 200, okEnvelope({
          token,
          user: { id: user.id, username: user.username, role: user.role },
        }))
      }

      if (route === 'POST /api/logout') {
        const token = bearerToken(req)
        if (token) auth.revokeSession(token)
        return sendJson(res, 200, okEnvelope())
      }

      if (route === 'GET /api/me') {
        const user = requireUser()
        return sendJson(res, 200, okEnvelope({
          user: { id: user.id, username: user.username, role: user.role },
        }))
      }

      if (route === 'POST /api/pair/init') {
        const { name, platform } = await readBody(req)
        const pairing = auth.createPairing({ name, platform })
        return sendJson(res, 200, okEnvelope(pairing))
      }

      if (route === 'GET /api/pair/status') {
        const pairId = url.searchParams.get('pairId')
        if (!pairId) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '缺少 pairId')
        return sendJson(res, 200, okEnvelope(auth.getPairingStatus(pairId)))
      }

      if (route === 'POST /api/pair/claim') {
        const user = requireUser()
        const { code } = await readBody(req)
        const result = auth.claimPairing(code, user.id)
        if (!result.ok) throw makeError(ERROR_CODES.AUTH_PAIRING_EXPIRED, result.error || '配对失败')
        return sendJson(res, 200, okEnvelope(result))
      }

      if (route === 'GET /api/devices') {
        const user = requireUser()
        const online = devices.list(user.id)
        const stored = auth.listDevices(user.id)
        const map = new Map(stored.map((d) => [d.id, { ...d, online: false }]))
        for (const d of online) map.set(d.id, { ...(map.get(d.id) || {}), ...d, online: true })
        return sendJson(res, 200, okEnvelope({ devices: [...map.values()] }))
      }

      if (route === 'GET /api/session/current') {
        const user = requireUser()
        const sessionId = url.searchParams.get('sessionId') || DEFAULT_SESSION_ID
        const meta = sessions.get(user.id, sessionId)
        const messages = sessions.history(user.id, sessionId, { limit: 80 })
        return sendJson(res, 200, okEnvelope({ session: meta, messages }))
      }

      if (route === 'GET /api/session/history') {
        const user = requireUser()
        const sessionId = url.searchParams.get('sessionId') || DEFAULT_SESSION_ID
        const afterSeq = Number(url.searchParams.get('afterSeq') || 0)
        const limit = Math.min(Number(url.searchParams.get('limit') || 100), 500)
        const messages = sessions.history(user.id, sessionId, { afterSeq, limit })
        return sendJson(res, 200, okEnvelope({ sessionId, messages }))
      }

      if (route === 'POST /api/session/send') {
        const user = requireUser()
        const body = await readBody(req)
        const sessionId = body.sessionId || DEFAULT_SESSION_ID
        if (!String(body.text || '').trim()) {
          throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '消息不能为空')
        }
        const result = await conversation.runTurn({
          userId: user.id,
          sessionId,
          text: body.text,
          messageId: body.messageId,
          sourceDevice: body.sourceDevice,
          channel: 'http',
        })
        return sendJson(res, 200, result)
      }

      if (route === 'GET /api/memory') {
        const user = requireUser()
        return sendJson(res, 200, okEnvelope({ items: memory.list(user.id) }))
      }

      if (route === 'POST /api/memory') {
        const user = requireUser()
        const body = await readBody(req)
        const entry = memory.add(user.id, body)
        return sendJson(res, 200, okEnvelope(entry))
      }

      if (req.method === 'DELETE' && url.pathname.startsWith('/api/memory/')) {
        const user = requireUser()
        const id = decodeURIComponent(url.pathname.slice('/api/memory/'.length))
        const removed = memory.remove(user.id, id)
        if (!removed) throw makeError(ERROR_CODES.MEMORY_NOT_FOUND, '记忆不存在')
        return sendJson(res, 200, okEnvelope())
      }

      throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '接口不存在')
    } catch (err) {
      const envelope = errorEnvelope(err)
      const status = {
        [ERROR_CODES.AUTH_UNAUTHENTICATED]: 401,
        [ERROR_CODES.AUTH_TOKEN_EXPIRED]: 401,
        [ERROR_CODES.AUTH_BAD_CREDENTIALS]: 401,
        [ERROR_CODES.AUTH_FORBIDDEN]: 403,
        [ERROR_CODES.AUTH_ALREADY_INITIALIZED]: 403,
        [ERROR_CODES.AUTH_SETUP_LOCALHOST_ONLY]: 403,
        [ERROR_CODES.MEMORY_NOT_FOUND]: 404,
      }[envelope.error.code] || 400
      return sendJson(res, status, envelope)
    }
  }
}

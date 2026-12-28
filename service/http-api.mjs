/**
 * Tianshu HTTP API（REST 只做门禁与非实时）
 *
 * 路由集中在这里，业务细节在 core/*。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ERROR_CODES, errorEnvelope, okEnvelope, makeError } from '../packages/shared/errors.mjs'
import { personaFile, appDir, ensureUserDirs } from './core/paths.mjs'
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

function readRawBody(req, maxBytes = 60 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '文件超过大小上限'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function isLocal(req) {
  const ip = req.socket.remoteAddress || ''
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
}

function boundedLimit(value, fallback, maximum) {
  if (value == null || String(value).trim() === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(1, Math.min(Math.trunc(parsed), maximum))
}

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}

export function createHttpHandler({
  releaseInfo = null,
  config,
  dataDir,
  webDir,
  runtime,
  version,
  startedAt,
  auth,
  sessions,
  memory,
  runStore,
  scheduleStore,
  cronStore,
  deliveryStore,
  scheduler,
  taskService,
  approvals,
  files,
  usageStore,
  conversation,
  devices,
  v1,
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

    const requireOwner = () => {
      const user = requireUser()
      if (user.role !== 'owner') throw makeError(ERROR_CODES.AUTH_FORBIDDEN, '需要 owner 权限')
      return user
    }

    try {
      if (req.method === 'GET' && STATIC_FILES[url.pathname]) {
        const [name, type] = STATIC_FILES[url.pathname]
        const file = path.join(webDir, name)
        if (!fs.existsSync(file)) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '页面不存在')
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' })
        fs.createReadStream(file).pipe(res)
        return
      }

      // ---- 移动端 App 前端（自 Jarvis app/web 拷贝）----
      if (req.method === 'GET' && (url.pathname === '/app' || url.pathname === '/app/' || url.pathname.startsWith('/app/'))) {
        const rel = decodeURIComponent(url.pathname.replace(/^\/app\/?/, '')) || 'index.html'
        const appWebDir = path.join(import.meta.dirname, '..', 'packages', 'tianquan', 'web')
        const file = path.resolve(appWebDir, rel)
        if ((file === appWebDir || file.startsWith(appWebDir + path.sep)) && fs.existsSync(file) && fs.statSync(file).isFile()) {
          const ext = path.extname(file).toLowerCase()
          const type = ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png' })[ext] || 'application/octet-stream'
          res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' })
          fs.createReadStream(file).pipe(res)
          return
        }
        throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '页面不存在')
      }

      if (route === 'GET /favicon.ico') {
        res.writeHead(204)
        res.end()
        return
      }

      // ---- Jarvis App v1 适配层（/app/ 前端说 /api/v1/* 与 /api/file/*）----
      if (v1 && (url.pathname === '/api/v1' || url.pathname.startsWith('/api/v1/') || url.pathname.startsWith('/api/file/'))) {
        const handled = await v1(req, res, url)
        if (handled) return
      }

      if (route === 'GET /health') {
        return sendJson(res, 200, {
          ok: true,
          name: 'tianshu',
          version,
          commit: releaseInfo?.commit || null,
          builtAt: releaseInfo?.builtAt || null,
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
          commit: releaseInfo?.commit || null,
          builtAt: releaseInfo?.builtAt || null,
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

      if (route === 'POST /api/register') {
        const body = await readBody(req)
        const user = auth.registerWithInvite({
          code: body.code,
          username: body.username,
          password: body.password,
        })
        const token = auth.createSession(user.id)
        return sendJson(res, 200, okEnvelope({
          token,
          user: { id: user.id, username: user.username, role: user.role },
        }))
      }

      if (route === 'POST /api/invites') {
        const user = requireOwner()
        const body = await readBody(req)
        const invite = auth.createInvite(user.id, body)
        return sendJson(res, 200, okEnvelope({ invite }))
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

      if (route === 'PATCH /api/session') {
        const user = requireUser()
        const body = await readBody(req)
        const sessionId = body.sessionId || DEFAULT_SESSION_ID
        const meta = sessions.updateMeta(user.id, sessionId, {
          defaultDeviceId: body.defaultDeviceId || null,
        })
        return sendJson(res, 200, okEnvelope({ session: meta }))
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
        const limit = boundedLimit(url.searchParams.get('limit') ?? 100, 100, 500)
        const messages = sessions.history(user.id, sessionId, { afterSeq, limit })
        return sendJson(res, 200, okEnvelope({ sessionId, messages }))
      }

      if (route === 'POST /api/session/send') {
        const user = requireUser()
        if (runtime?.draining) throw makeError(ERROR_CODES.SESSION_BUSY, '服务正在重启，请稍后再试')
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

      if (route === 'GET /api/runs') {
        const user = requireUser()
        const status = url.searchParams.get('status')
        const limit = boundedLimit(url.searchParams.get('limit') ?? 50, 50, 200)
        return sendJson(res, 200, okEnvelope({ runs: runStore.list(user.id, { status, limit }) }))
      }

      if (req.method === 'GET' && /^\/api\/runs\/[^/]+$/.test(url.pathname)) {
        const user = requireUser()
        const runId = decodeURIComponent(url.pathname.slice('/api/runs/'.length))
        const run = runStore.get(user.id, runId)
        if (!run) throw makeError(ERROR_CODES.RUN_NOT_FOUND, 'Run 不存在')
        return sendJson(res, 200, okEnvelope({ run, events: runStore.events(user.id, runId, 200) }))
      }

      if (req.method === 'GET' && url.pathname.endsWith('/events') && url.pathname.startsWith('/api/runs/')) {
        const user = requireUser()
        const runId = decodeURIComponent(url.pathname.slice('/api/runs/'.length, -'/events'.length))
        const run = runStore.get(user.id, runId)
        if (!run) throw makeError(ERROR_CODES.RUN_NOT_FOUND, 'Run 不存在')
        return sendJson(res, 200, okEnvelope({ events: runStore.events(user.id, runId, 500) }))
      }

      if (req.method === 'POST' && url.pathname.endsWith('/instruct') && url.pathname.startsWith('/api/runs/')) {
        const user = requireUser()
        const runId = decodeURIComponent(url.pathname.slice('/api/runs/'.length, -'/instruct'.length))
        const body = await readBody(req)
        const ok = conversation.instructRun(user.id, runId, body.text)
        if (!ok) throw makeError(ERROR_CODES.RUN_NOT_FOUND, 'Run 不在执行或插话队列已满')
        return sendJson(res, 200, okEnvelope({ accepted: true }))
      }

      if (req.method === 'POST' && url.pathname.endsWith('/promote') && url.pathname.startsWith('/api/runs/')) {
        const user = requireUser()
        const runId = decodeURIComponent(url.pathname.slice('/api/runs/'.length, -'/promote'.length))
        const task = taskService.promote(user.id, runId)
        return sendJson(res, 200, okEnvelope({ task }))
      }

      if (req.method === 'POST' && url.pathname.endsWith('/cancel') && url.pathname.startsWith('/api/runs/')) {
        const user = requireUser()
        const runId = decodeURIComponent(url.pathname.slice('/api/runs/'.length, -'/cancel'.length))
        const run = runStore.get(user.id, runId)
        if (!run) throw makeError(ERROR_CODES.RUN_NOT_FOUND, 'Run 不存在')
        const cancelled = conversation.cancelRun(user.id, runId)
        if (!cancelled && run.status === 'running') {
          runStore.finish(user.id, runId, 'cancelled', { error: { code: 'USER_CANCELLED', message: '用户取消' } })
        }
        return sendJson(res, 200, okEnvelope({ cancelled: cancelled || run.status === 'running' }))
      }

      if (route === 'POST /api/device/call') {
        const user = requireUser()
        const body = await readBody(req)
        if (!body.tool) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '缺少 tool')
        const data = await devices.call(user.id, body.tool, body.args || {}, {
          target: body.target || null,
          sourceDevice: body.sourceDevice || null,
          timeoutMs: body.timeoutMs,
        })
        return sendJson(res, 200, okEnvelope({ data }))
      }

      // ---- 用量 ----
      if (route === 'GET /api/usage') {
        const user = requireUser()
        const month = url.searchParams.get('month') || undefined
        return sendJson(res, 200, okEnvelope(usageStore.summary(user.id, { month })))
      }

      // ---- 文件 ----
      if (route === 'GET /api/files') {
        const user = requireUser()
        const box = url.searchParams.get('box')
        return sendJson(res, 200, okEnvelope({ files: files.list(user.id, { box }) }))
      }

      if (route === 'POST /api/files') {
        const user = requireUser()
        const maxBytes = config.storage.maxUploadMb * 1024 * 1024
        const buffer = await readRawBody(req, maxBytes)
        const rawName = req.headers['x-file-name'] ? decodeURIComponent(req.headers['x-file-name']) : `upload-${Date.now()}.bin`
        const kind = req.headers['x-file-kind'] || 'inbox'
        const entry = files.saveInbound(user.id, { name: rawName, buffer, kind })
        return sendJson(res, 200, okEnvelope({ file: entry }))
      }

      if (req.method === 'GET' && /^\/api\/files\/[^/]+\/download$/.test(url.pathname)) {
        const token = bearerToken(req) || url.searchParams.get('token')
        const user = token ? auth.getUserByToken(token) : null
        if (!user) throw makeError(ERROR_CODES.AUTH_UNAUTHENTICATED, '未登录或令牌失效')
        const fileId = decodeURIComponent(url.pathname.slice('/api/files/'.length, -'/download'.length))
        const entry = files.get(user.id, fileId)
        if (!entry) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '文件不存在')
        res.writeHead(200, {
          'content-type': entry.mime,
          'content-length': entry.size,
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(entry.name)}`,
        })
        fs.createReadStream(entry.path).pipe(res)
        return
      }

      if (req.method === 'POST' && /^\/api\/files\/[^/]+\/archive$/.test(url.pathname)) {
        const user = requireUser()
        const fileId = decodeURIComponent(url.pathname.slice('/api/files/'.length, -'/archive'.length))
        const ok = files.archiveOutbound(user.id, fileId)
        if (!ok) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '文件不存在或不在 outbox')
        return sendJson(res, 200, okEnvelope())
      }

      // ---- 审批 ----
      if (route === 'GET /api/approvals') {
        const user = requireUser()
        return sendJson(res, 200, okEnvelope({
          approvals: approvals.list(user.id),
          recent: typeof approvals.recent === 'function' ? approvals.recent(user.id, 20) : [],
        }))
      }

      // 审批一次记忆：已同意过的工具（后续同工具免审批）
      if (route === 'GET /api/approvals/allowlist') {
        const user = requireUser()
        return sendJson(res, 200, okEnvelope({ tools: approvals.listApprovedTools?.(user.id) || [] }))
      }

      if (req.method === 'DELETE' && url.pathname.startsWith('/api/approvals/allowlist/')) {
        const user = requireUser()
        const tool = decodeURIComponent(url.pathname.slice('/api/approvals/allowlist/'.length))
        const removed = approvals.revokeTool?.(user.id, tool) || false
        if (!removed) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '该工具没有免审批记录')
        return sendJson(res, 200, okEnvelope({ tools: approvals.listApprovedTools?.(user.id) || [] }))
      }

      if (req.method === 'POST' && url.pathname.endsWith('/decision') && url.pathname.startsWith('/api/approvals/')) {
        const user = requireUser()
        const approvalId = decodeURIComponent(url.pathname.slice('/api/approvals/'.length, -'/decision'.length))
        const body = await readBody(req)
        const record = approvals.decide(user.id, approvalId, !!body.approve)
        if (!record) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '审批不存在或已处理')
        return sendJson(res, 200, okEnvelope({ approval: record }))
      }

      // ---- 后台任务 ----
      if (route === 'GET /api/tasks') {
        const user = requireUser()
        const status = url.searchParams.get('status')
        const limit = boundedLimit(url.searchParams.get('limit') ?? 50, 50, 200)
        return sendJson(res, 200, okEnvelope({ tasks: taskService.list(user.id, { status, limit }) }))
      }

      if (route === 'POST /api/tasks') {
        const user = requireUser()
        const body = await readBody(req)
        const task = taskService.create(user.id, body)
        return sendJson(res, 200, okEnvelope({ task }))
      }

      if (req.method === 'GET' && /^\/api\/tasks\/[^/]+$/.test(url.pathname)) {
        const user = requireUser()
        const taskId = decodeURIComponent(url.pathname.slice('/api/tasks/'.length))
        const task = taskService.get(user.id, taskId)
        if (!task) throw makeError(ERROR_CODES.TASK_NOT_FOUND, '任务不存在')
        return sendJson(res, 200, okEnvelope({ task }))
      }

      if (req.method === 'POST' && url.pathname.endsWith('/cancel') && url.pathname.startsWith('/api/tasks/')) {
        const user = requireUser()
        const taskId = decodeURIComponent(url.pathname.slice('/api/tasks/'.length, -'/cancel'.length))
        const result = taskService.cancel(user.id, taskId)
        if (!result.ok) throw makeError(result.error === 'TASK_NOT_FOUND' ? ERROR_CODES.TASK_NOT_FOUND : ERROR_CODES.RUN_ALREADY_FINISHED, '任务无法取消')
        return sendJson(res, 200, okEnvelope(result))
      }

      if (req.method === 'POST' && url.pathname.endsWith('/resume') && url.pathname.startsWith('/api/tasks/')) {
        const user = requireUser()
        const taskId = decodeURIComponent(url.pathname.slice('/api/tasks/'.length, -'/resume'.length))
        const task = taskService.resume(user.id, taskId)
        return sendJson(res, 200, okEnvelope({ task }))
      }

      // ---- 日程 ----
      if (route === 'GET /api/schedules') {
        const user = requireUser()
        const includeDone = url.searchParams.get('includeDone') === '1'
        return sendJson(res, 200, okEnvelope({ schedules: scheduleStore.list(user.id, { includeDone }) }))
      }

      if (route === 'POST /api/schedules') {
        const user = requireUser()
        const body = await readBody(req)
        const item = scheduleStore.create(user.id, body)
        return sendJson(res, 200, okEnvelope({ schedule: item }))
      }

      if (req.method === 'POST' && url.pathname.startsWith('/api/schedules/')) {
        const user = requireUser()
        const parts = url.pathname.split('/').filter(Boolean) // api,schedules,id,action
        const id = decodeURIComponent(parts[2] || '')
        const action = parts[3] || ''
        if (!id) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '缺少日程 id')
        if (action === 'done') {
          const body = await readBody(req)
          const item = scheduleStore.markDone(user.id, id, body.outcome || '')
          if (!item) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '日程不存在')
          return sendJson(res, 200, okEnvelope({ schedule: item }))
        }
        if (action === 'cancel') {
          const item = scheduleStore.cancel(user.id, id)
          if (!item) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '日程不存在')
          return sendJson(res, 200, okEnvelope({ schedule: item }))
        }
        throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '未知日程操作')
      }

      if (req.method === 'DELETE' && url.pathname.startsWith('/api/schedules/')) {
        const user = requireUser()
        const id = decodeURIComponent(url.pathname.slice('/api/schedules/'.length))
        if (!scheduleStore.delete(user.id, id)) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '日程不存在')
        return sendJson(res, 200, okEnvelope())
      }

      // ---- 定时任务 ----
      if (route === 'GET /api/cron') {
        const user = requireUser()
        return sendJson(res, 200, okEnvelope({ jobs: cronStore.list(user.id) }))
      }

      if (route === 'POST /api/cron') {
        const user = requireUser()
        const body = await readBody(req)
        const job = cronStore.create(user.id, body)
        return sendJson(res, 200, okEnvelope({ job }))
      }

      if (req.method === 'PATCH' && url.pathname.startsWith('/api/cron/')) {
        const user = requireUser()
        const id = decodeURIComponent(url.pathname.slice('/api/cron/'.length))
        const body = await readBody(req)
        const job = cronStore.update(user.id, id, body)
        if (!job) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '定时任务不存在')
        return sendJson(res, 200, okEnvelope({ job }))
      }

      if (req.method === 'DELETE' && url.pathname.startsWith('/api/cron/')) {
        const user = requireUser()
        const id = decodeURIComponent(url.pathname.slice('/api/cron/'.length))
        if (!cronStore.remove(user.id, id)) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '定时任务不存在')
        return sendJson(res, 200, okEnvelope())
      }

      // ---- 投递 ----
      if (route === 'GET /api/delivery') {
        const user = requireUser()
        return sendJson(res, 200, okEnvelope({ items: deliveryStore.list(user.id, 200) }))
      }

      if (route === 'POST /api/delivery/flush') {
        const user = requireUser()
        const count = scheduler ? scheduler.flush(user.id) : 0
        return sendJson(res, 200, okEnvelope({ flushed: count }))
      }

      if (req.method === 'PATCH' && url.pathname.startsWith('/api/schedules/')) {
        const user = requireUser()
        const id = decodeURIComponent(url.pathname.slice('/api/schedules/'.length))
        const body = await readBody(req)
        const item = scheduleStore.update(user.id, id, body)
        if (!item) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '日程不存在')
        return sendJson(res, 200, okEnvelope({ schedule: item }))
      }

      // ---- 人设 / 设置 ----
      if (route === 'GET /api/persona') {
        const user = requireUser()
        const file = personaFile(dataDir, user.id)
        const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
        return sendJson(res, 200, okEnvelope({ content }))
      }

      if (route === 'PUT /api/persona') {
        const user = requireUser()
        const body = await readBody(req)
        const content = String(body.content || '')
        if (content.length > 20000) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '人设内容过长')
        ensureUserDirs(dataDir, user.id)
        fs.writeFileSync(personaFile(dataDir, user.id), content, 'utf8')
        return sendJson(res, 200, okEnvelope({ content }))
      }

      if (route === 'GET /api/settings') {
        const user = requireUser()
        const file = path.join(appDir(dataDir, user.id), 'settings.json')
        const settings = fs.existsSync(file)
          ? JSON.parse(fs.readFileSync(file, 'utf8'))
          : { notifications: { enabled: true, doNotDisturb: false }, appearance: { theme: 'system' } }
        return sendJson(res, 200, okEnvelope({ settings }))
      }

      if (route === 'PUT /api/settings') {
        const user = requireUser()
        const body = await readBody(req)
        ensureUserDirs(dataDir, user.id)
        const file = path.join(appDir(dataDir, user.id), 'settings.json')
        const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
        const settings = { ...current, ...(body.settings || body), updatedAt: new Date().toISOString() }
        fs.writeFileSync(file, JSON.stringify(settings, null, 2), 'utf8')
        return sendJson(res, 200, okEnvelope({ settings }))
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

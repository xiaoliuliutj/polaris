/**
 * Jarvis App v1 HTTP 适配（/api/v1/*、/api/file/*）
 *
 * /app/ 前端拷自 Jarvis App（app/web），它请求的是 Jarvis 的 v1 接口形状；
 * 这里把这些请求翻译到 Polaris 现有 core 服务（sessions / conversation / scheduleStore /
 * cronStore / approvals / files / usageStore / devices / tools），不改 Polaris 原生 /api/*。
 *
 * 响应约定（按 /app/ 前端的读取方式）：失败统一 { ok:false, error:<文案> }；
 * 成功时直接把前端要的字段铺在顶层（v1 形状，不再套 { ok, data } 信封）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { personaFile, appDir, ensureUserDirs, usageDir } from '../core/paths.mjs'
import { readAppRelease } from '../core/app-release.mjs'
import {
  mapApproval,
  mapCron,
  mapSchedule,
  mapSessionMessage,
  shortText,
  polarisCronSchedule,
} from './v1-shared.mjs'
import { kindOfFile, mimeOfName } from '../core/media-type.mjs'
import { readState, evaluateState } from '../core/state.mjs'
import { readCronArchive } from '../core/cron-history.mjs'
import { listCatalog, getCatalogTool, updateCatalogTool } from '../core/tool-catalog.mjs'

const SESSION_PAGE = 80
const MILLION = 1_000_000

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 2 * 1024 * 1024) {
        reject(Object.assign(new Error('请求体过大'), { status: 400 }))
        req.destroy()
      }
    })
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}) }
      catch { reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 })) }
    })
    req.on('error', reject)
  })
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(Object.assign(new Error('文件超过大小上限'), { status: 400 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function bearerToken(req) {
  const h = req.headers.authorization || ''
  const m = /^Bearer\s+(.+)$/i.exec(h)
  return m ? m[1].trim() : null
}

function readSettings(dataDir, userId) {
  const file = path.join(appDir(dataDir, userId), 'settings.json')
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch {
    return {}
  }
}

function writeSettings(dataDir, userId, next) {
  ensureUserDirs(dataDir, userId)
  const file = path.join(appDir(dataDir, userId), 'settings.json')
  fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8')
  return next
}

function withSettingsDefaults(settings = {}) {
  return {
    assistantName: 'Jarvis',
    testMode: true,
    voiceReply: false,
    ...settings,
  }
}

function readPricing(dataDir, userId) {
  const file = path.join(appDir(dataDir, userId), 'pricing.json')
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object') return null
    return {
      input: Number(raw.input) || 0,
      output: Number(raw.output) || 0,
      cacheRead: Number(raw.cacheRead) || 0,
      cacheWrite: Number(raw.cacheWrite) || 0,
      currency: raw.currency === 'CNY' ? 'CNY' : 'USD',
    }
  } catch {
    return null
  }
}

function estimateCost(tokens, pricing) {
  if (!pricing) return null
  return (Number(tokens.inputTokens) || 0) / MILLION * (Number(pricing.input) || 0)
    + (Number(tokens.outputTokens) || 0) / MILLION * (Number(pricing.output) || 0)
    + (Number(tokens.cacheReadTokens) || 0) / MILLION * (Number(pricing.cacheRead) || 0)
    + (Number(tokens.cacheWriteTokens) || 0) / MILLION * (Number(pricing.cacheWrite) || 0)
}

function rowTokens(row) {
  return {
    inputTokens: Number(row.input) || 0,
    outputTokens: Number(row.output) || 0,
    cacheReadTokens: Number(row.cacheRead) || 0,
    cacheWriteTokens: Number(row.cacheWrite) || 0,
  }
}

function tokenTotal(tokens) {
  return (tokens.inputTokens || 0) + (tokens.outputTokens || 0)
    + (tokens.cacheReadTokens || 0) + (tokens.cacheWriteTokens || 0)
}

/** 读取区间内的用量记录（按 usage 目录里实际存在的月份文件遍历，避免「全部」区间空转几百年） */
function readUsageRows(usageStore, dataDir, userId, { fromMs = 0, toMs = Infinity } = {}) {
  const dir = usageDir(dataDir, userId)
  let names = []
  try {
    names = fs.readdirSync(dir).filter((n) => /^\d{4}-\d{2}\.jsonl$/.test(n))
  } catch (err) {
    if (err.code === 'ENOENT') return []
    const failure = new Error(`读取用量目录失败（${dir}）：${err.message}`, { cause: err })
    failure.status = 500
    throw failure
  }
  const rows = []
  for (const name of names) {
    const month = name.slice(0, 7)
    for (const row of usageStore.list(userId, { month, limit: 1e9 })) {
      const t = Date.parse(row.ts) || 0
      if (t >= fromMs && t < toMs) rows.push(row)
    }
  }
  rows.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0))
  return rows
}

function parseRange(url) {
  const fromRaw = url.searchParams.get('from')
  const toRaw = url.searchParams.get('to')
  const fromMs = fromRaw ? Date.parse(fromRaw) : NaN
  const toMs = toRaw ? Date.parse(toRaw) : NaN
  return {
    fromMs: Number.isFinite(fromMs) ? fromMs : 0,
    toMs: Number.isFinite(toMs) ? toMs : Infinity,
  }
}

function usageMessageOf(userId, row, pricing, runStore) {
  const tokens = rowTokens(row)
  const run = row.runId && runStore ? runStore.get(userId, row.runId) : null
  const msg = {
    turnId: row.runId || `${row.ts}|${row.model || 'llm'}`,
    preview: run?.instruction ? shortText(run.instruction, 60) : '对话（无预览）',
    firstTs: row.ts,
    level: 'message',
    calls: 1,
    ...tokens,
    totalTokens: tokenTotal(tokens),
    status: 'ok',
    tools: [],
  }
  const cost = estimateCost(tokens, pricing)
  if (cost != null) msg.estimatedCost = cost
  return msg
}

function buildUsageSummary(userId, rows, { pricing, runStore, messageLimit = 20 }) {
  const byModel = {}
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const days = new Set()
  for (const row of rows) {
    const tokens = rowTokens(row)
    totals.inputTokens += tokens.inputTokens
    totals.outputTokens += tokens.outputTokens
    totals.cacheReadTokens += tokens.cacheReadTokens
    totals.cacheWriteTokens += tokens.cacheWriteTokens
    const name = row.model || 'unknown'
    const bucket = byModel[name] || (byModel[name] = {
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 0,
    })
    bucket.inputTokens += tokens.inputTokens
    bucket.outputTokens += tokens.outputTokens
    bucket.cacheReadTokens += tokens.cacheReadTokens
    bucket.cacheWriteTokens += tokens.cacheWriteTokens
    bucket.calls += 1
    if (row.ts) days.add(String(row.ts).slice(0, 10))
  }
  for (const bucket of Object.values(byModel)) {
    const cost = estimateCost(bucket, pricing)
    if (cost != null) bucket.estimatedCost = cost
  }
  const summary = {
    messageTotal: rows.length,
    llmCalls: rows.length,
    ...totals,
    totalTokens: tokenTotal(totals),
    activeDays: days.size,
    avgLatencyMs: 0,
    errors: 0,
    generatedAt: new Date().toISOString(),
    byModel,
    pricing: pricing || null,
    messages: [],
  }
  const totalCost = estimateCost(totals, pricing)
  if (totalCost != null) summary.estimatedCost = totalCost

  const limit = Math.max(1, Math.min(Number(messageLimit) || 20, 100))
  const recent = rows.slice(-limit).reverse()
  summary.messages = recent.map((row) => usageMessageOf(userId, row, pricing, runStore))
  return summary
}

export function createV1Handler(deps) {
  const {
    config,
    dataDir,
    runtime,
    version,
    auth,
    sessions,
    runStore,
    scheduleStore,
    cronStore,
    approvals,
    files,
    usageStore,
    modelStore,
    contextStore,
    ledgerStore,
    conversation,
    devices,
    tools,
  } = deps
  const TZ = config.scheduler?.timezone || 'Asia/Shanghai'
  const cronView = (job) => mapCron(job, { timezone: TZ })

  const requireUser = (req) => {
    const token = bearerToken(req)
    const user = token ? auth.getUserByToken(token) : null
    if (!user) throw Object.assign(new Error('未登录或令牌失效'), { status: 401 })
    return user
  }

  const requireUserAny = (req, url) => {
    const token = bearerToken(req) || url.searchParams.get('token')
    const user = token ? auth.getUserByToken(token) : null
    if (!user) throw Object.assign(new Error('未登录或令牌失效'), { status: 401 })
    return user
  }

  const meView = (user) => {
    const settings = readSettings(dataDir, user.id)
    return {
      userId: user.id,
      principalId: user.id,
      nickname: String(settings.nickname || user.username),
      account: user.username,
      accountId: user.id,
      owner: user.role === 'owner',
      testMode: settings.testMode !== false,
    }
  }

  const runSourceOf = (userId, runId, cache) => {
    if (!runId || !runStore) return null
    if (!cache.has(runId)) cache.set(runId, runStore.get(userId, runId)?.source || null)
    return cache.get(runId)
  }

  const mapMsg = (userId, msg, cache) => {
    const runSource = msg.type === 'assistant' ? runSourceOf(userId, msg.meta?.runId, cache) : null
    return mapSessionMessage(msg, { runSource })
  }

  /** 可展示消息（过滤 tool 等不可展示行）：历史翻页按可展示消息算条数，一页就是 limit 条 */
  const visibleMessages = (userId, all) => {
    const cache = new Map()
    return all.map((m) => mapMsg(userId, m, cache)).filter(Boolean)
  }

  const catalogFor = (user) => ({ dataDir, tools, userId: user.id, role: user.role || 'user' })

  const personaView = (user) => {
    const file = personaFile(dataDir, user.id)
    const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
    const settings = readSettings(dataDir, user.id)
    return {
      persona: content,
      status: {
        style: settings.personaStatusStyle || 'auto',
        suffix: settings.personaStatusSuffix || '',
      },
      presets: [],
    }
  }

  return async function handleV1(req, res, url) {
    const p = url.pathname

    try {
      const reply = (status, obj) => {
        sendJson(res, status, obj)
        return true
      }
      const fail = (status, message) => { throw Object.assign(new Error(message), { status }) }

      // ---------- 认证 ----------
      if (req.method === 'POST' && p === '/api/v1/auth/login') {
        const body = await readJsonBody(req)
        const account = String(body.account ?? body.username ?? '').trim()
        const password = String(body.password ?? '')
        const user = auth.verifyUser(account, password)
        if (!user) return reply(401, { ok: false, error: '账号或密码错误' })
        const tokenId = auth.createSession(user.id)
        return reply(200, {
          tokenId,
          user: { id: user.id, username: user.username, role: user.role },
          owner: user.role === 'owner',
        })
      }

      if (req.method === 'POST' && p === '/api/v1/auth/register') {
        const body = await readJsonBody(req)
        const account = String(body.account ?? body.username ?? '').trim()
        const password = String(body.password ?? '')
        const invite = String(body.invite ?? body.code ?? '').trim()
        if (!account || password.length < 4) return reply(400, { ok: false, error: '请填写账号和至少 4 位密码' })
        if (!invite) return reply(400, { ok: false, error: '注册需要邀请码（北极星账号由管理员用邀请码开通）' })
        const user = auth.registerWithInvite({ code: invite, username: account, password })
        const tokenId = auth.createSession(user.id)
        return reply(200, {
          tokenId,
          user: { id: user.id, username: user.username, role: user.role },
          owner: user.role === 'owner',
        })
      }

      if (req.method === 'POST' && p === '/api/v1/auth/logout') {
        const token = bearerToken(req)
        if (token) auth.revokeSession(token)
        return reply(200, { ok: true })
      }

      // ---------- 账号 ----------
      if (req.method === 'GET' && p === '/api/v1/me') {
        const user = requireUser(req)
        return reply(200, meView(user))
      }

      if (req.method === 'PUT' && p === '/api/v1/me') {
        const user = requireUser(req)
        const body = await readJsonBody(req)
        const nickname = String(body.nickname ?? '').trim().slice(0, 40)
        if (!nickname) return reply(400, { ok: false, error: '昵称不能为空' })
        const next = { ...readSettings(dataDir, user.id), nickname, updatedAt: new Date().toISOString() }
        writeSettings(dataDir, user.id, next)
        return reply(200, meView(user))
      }

      // ---------- 会话 ----------
      if (req.method === 'GET' && p === '/api/v1/sessions') {
        const user = requireUser(req)
        const current = sessions.getCurrentId(user.id)
        const rows = sessions.list(user.id)
          .map((s) => {
            const messages = sessions.history(user.id, s.id, { limit: 0 })
            const firstUser = messages.find((m) => m.type === 'user' && String(m.text || '').trim())
            return {
              sessionId: s.id,
              name: s.name || s.id,
              createdAt: s.createdAt || null,
              lastActiveAt: s.lastActiveAt || null,
              isCurrent: s.id === current,
              messageCount: messages.length,
              preview: firstUser ? shortText(firstUser.text, 40) : '',
            }
          })
          .sort((a, b) => String(b.lastActiveAt || '').localeCompare(String(a.lastActiveAt || '')))
        return reply(200, { ok: true, current, sessions: rows })
      }

      if (req.method === 'POST' && p === '/api/v1/sessions') {
        const user = requireUser(req)
        const body = await readJsonBody(req)
        const meta = sessions.create(user.id, { name: body.name })
        return reply(200, {
          ok: true,
          sessionId: meta.id,
          session: { sessionId: meta.id, name: meta.name, createdAt: meta.createdAt, lastActiveAt: meta.lastActiveAt, isCurrent: true },
        })
      }

      const sessionSwitchMatch = req.method === 'POST' && p.match(/^\/api\/v1\/sessions\/([^/]+)\/switch$/)
      if (sessionSwitchMatch) {
        const user = requireUser(req)
        const id = decodeURIComponent(sessionSwitchMatch[1])
        const exists = sessions.list(user.id).some((s) => s.id === id)
        if (!exists) return reply(404, { ok: false, error: '会话不存在' })
        const meta = sessions.setCurrent(user.id, id)
        if (!meta) return reply(404, { ok: false, error: '会话不存在' })
        return reply(200, { ok: true, sessionId: id, session: { sessionId: id, name: meta.name } })
      }

      if (req.method === 'GET' && p === '/api/v1/session/current') {
        const user = requireUser(req)
        const sessionId = sessions.getCurrentId(user.id)
        const meta = sessions.get(user.id, sessionId)
        const all = sessions.history(user.id, sessionId, { limit: 0 })
        const visible = visibleMessages(user.id, all)
        const page = visible.slice(-SESSION_PAGE)
        const active = typeof conversation.activeRun === 'function' ? conversation.activeRun(user.id) : null
        return reply(200, {
          session: { sessionId, compactedSeq: Number(meta.compactedSeq) || 0, handoffAt: meta.handoffAt || null },
          sessionId,
          cursor: all.length ? all[all.length - 1].seq : 0,
          messages: page,
          oldestSeq: page.length ? page[0].seq : 0,
          hasMore: page.length < visible.length,
          context: contextStore.read(user.id, sessionId),
          owner: user.role === 'owner',
          unread: 0,
          running: active ? { state: 'thinking', since: active.startedAt } : null,
        })
      }

      if (req.method === 'GET' && p === '/api/v1/session/history') {
        const user = requireUser(req)
        const before = Number(url.searchParams.get('before') || 0)
        const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 120, 500))
        const sessionId = sessions.getCurrentId(user.id)
        const all = sessions.history(user.id, sessionId, { limit: 0 })
        const visible = visibleMessages(user.id, all)
        const older = before > 0 ? visible.filter((m) => m.seq < before) : visible
        const page = older.slice(-limit)
        return reply(200, {
          sessionId,
          messages: page,
          oldestSeq: page.length ? page[0].seq : (before || 0),
          hasMore: older.length > page.length,
        })
      }

      if (req.method === 'GET' && p === '/api/v1/sync') {
        const user = requireUser(req)
        const after = Number(url.searchParams.get('after') || 0)
        const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 200, 500))
        const sessionId = sessions.getCurrentId(user.id)
        const all = sessions.history(user.id, sessionId, { limit: 0 })
        const fresh = all.filter((m) => m.seq > after)
        const page = fresh.slice(0, limit)
        const cache = new Map()
        return reply(200, {
          ok: true,
          session: { sessionId },
          sessionId,
          messages: page.map((m) => mapMsg(user.id, m, cache)).filter(Boolean),
          cursor: page.length ? page[page.length - 1].seq : after,
          unread: 0,
        })
      }

      if (req.method === 'POST' && p === '/api/v1/session/message') {
        const user = requireUser(req)
        if (runtime?.draining) return reply(503, { ok: false, error: '服务正在重启，请稍后再试' })
        const body = await readJsonBody(req)
        const text = String(body.text ?? '')
        const attachmentIds = Array.isArray(body.attachmentIds) ? body.attachmentIds : []
        if (!text.trim() && !attachmentIds.length) return reply(400, { ok: false, error: '消息不能为空' })
        if (text.length > 20000) return reply(400, { ok: false, error: '消息不能超过 20000 字符' })
        const clientMessageId = body.clientMessageId ? String(body.clientMessageId) : null
        const sessionId = sessions.getCurrentId(user.id)
        if (clientMessageId) {
          const existing = sessions.history(user.id, sessionId, { limit: 0 })
            .find((m) => m.messageId === clientMessageId)
          if (existing) return reply(200, { ok: true, deduped: true })
        }
        const attachments = attachmentIds
          .map((id) => files.get(user.id, String(id)))
          .filter(Boolean)
          .map((entry) => ({
            id: entry.id,
            mediaId: entry.id,
            fileName: entry.name,
            mime: entry.mime,
            size: entry.size,
            kind: kindOfFile(entry.mime, entry.name),
          }))
        conversation.runTurn({
          userId: user.id,
          sessionId,
          text,
          messageId: clientMessageId,
          channel: 'app',
          attachments,
        }).catch(() => {})
        return reply(200, { ok: true })
      }

      if (req.method === 'POST' && p === '/api/v1/session/interrupt') {
        const user = requireUser(req)
        const active = typeof conversation.activeRun === 'function' ? conversation.activeRun(user.id) : null
        if (!active) return reply(409, { ok: false, error: '当前没有进行中的回合' })
        const cancelled = conversation.cancelRun(user.id, active.runId)
        return reply(200, { ok: true, cancelled })
      }

      if (req.method === 'POST' && p === '/api/v1/session/compact') {
        const user = requireUser(req)
        const sessionId = sessions.getCurrentId(user.id)
        const startedAt = Date.now()
        let requestAborted = false
        const onAborted = () => {
          requestAborted = true
          console.warn(`[compact-http] request aborted: userId=${user.id} sessionId=${sessionId} elapsed_ms=${Date.now() - startedAt} layer=http_client_or_intermediary`)
        }
        req.once('aborted', onAborted)
        const result = await conversation.compactSession(user.id, sessionId)
        const elapsed = Date.now() - startedAt
        if (!result.ok) {
          console.warn(`[compact-http] failed: userId=${user.id} sessionId=${sessionId} elapsed_ms=${elapsed} request_aborted=${requestAborted} layer=service error=${result.error || '压缩失败'}`)
          if (requestAborted) return true
          return reply(400, { ok: false, error: result.error || '压缩失败' })
        }
        console.info(`[compact-http] persisted: userId=${user.id} sessionId=${sessionId} compacted_upto=${result.compactedUpto} elapsed_ms=${elapsed} request_aborted=${requestAborted}`)
        if (requestAborted) return true
        const { ok: _ok, ...rest } = result
        return reply(200, { ok: true, ...rest })
      }

      if (req.method === 'POST' && p === '/api/v1/read') {
        requireUser(req)
        return reply(200, { ok: true })
      }

      if (req.method === 'GET' && p === '/api/v1/context') {
        const user = requireUser(req)
        return reply(200, { ok: true, context: contextStore.read(user.id, sessions.getCurrentId(user.id)) })
      }

      // ---------- 附件上传 / 媒体 ----------
      if (req.method === 'POST' && p === '/api/v1/upload') {
        const user = requireUser(req)
        const maxBytes = config.storage.maxUploadMb * 1024 * 1024
        const buffer = await readRawBody(req, maxBytes)
        const rawName = req.headers['x-file-name']
          ? decodeURIComponent(String(req.headers['x-file-name']))
          : `upload-${Date.now()}.bin`
        // 优先用上传请求声明的 Content-Type（App 端语音是 audio/mp4 等）；缺失或 octet-stream 时按扩展名推断
        const headerMime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
        const declaredMime = headerMime && headerMime !== 'application/octet-stream'
          ? headerMime
          : mimeOfName(rawName)
        const entry = files.saveInbound(user.id, { name: rawName, buffer, kind: 'inbox', mime: declaredMime })
        const token = bearerToken(req)
        return reply(200, {
          id: entry.id,
          fileName: entry.name,
          mime: entry.mime,
          size: entry.size,
          url: `/api/v1/media/${encodeURIComponent(entry.id)}?token=${encodeURIComponent(token || '')}`,
        })
      }

      const previewMatch = req.method === 'GET' && p.match(/^\/api\/v1\/file\/([^/]+)\/preview$/)
      if (previewMatch) {
        const user = requireUser(req)
        const entry = files.get(user.id, decodeURIComponent(previewMatch[1]))
        if (!entry) return reply(404, { ok: false, error: '文件不存在' })
        return reply(200, { text: '', meta: { note: '北极星暂不支持在线解析文档预览，请下载后打开' } })
      }

      const mediaMatch = req.method === 'GET'
        && (p.match(/^\/api\/v1\/media\/([^/]+)$/) || p.match(/^\/api\/file\/([^/]+)$/) || p.match(/^\/api\/v1\/file\/([^/]+)$/))
      if (mediaMatch) {
        const user = requireUserAny(req, url)
        const entry = files.get(user.id, decodeURIComponent(mediaMatch[1]))
        if (!entry) return reply(404, { ok: false, error: '文件不存在' })
        const size = Number(entry.size) || fs.statSync(entry.path).size
        const baseHeaders = {
          'content-type': entry.mime,
          'accept-ranges': 'bytes',
          'cache-control': 'private, max-age=3600',
        }
        // 视频 / 音频播放器会带 Range 请求：支持字节范围，网页与系统播放器才能拖动进度
        const rangeRaw = req.headers.range
        const range = typeof rangeRaw === 'string' ? /^bytes=(\d*)-(\d*)$/i.exec(rangeRaw.trim()) : null
        if (range) {
          const startRaw = range[1]
          const endRaw = range[2]
          let start
          let end
          if (startRaw === '' && endRaw !== '') {
            const suffix = Number(endRaw)
            start = Math.max(0, size - suffix)
            end = size - 1
          } else {
            start = Number(startRaw || 0)
            end = endRaw !== '' ? Math.min(Number(endRaw), size - 1) : size - 1
          }
          if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
            res.writeHead(416, { ...baseHeaders, 'content-range': `bytes */${size}` })
            res.end()
            return true
          }
          res.writeHead(206, {
            ...baseHeaders,
            'content-length': end - start + 1,
            'content-range': `bytes ${start}-${end}/${size}`,
          })
          fs.createReadStream(entry.path, { start, end }).pipe(res)
          return true
        }
        res.writeHead(200, { ...baseHeaders, 'content-length': size })
        fs.createReadStream(entry.path).pipe(res)
        return true
      }

      // ---------- 设置 / 人设 / 心情 / 设备 ----------
      if (req.method === 'GET' && p === '/api/v1/settings') {
        const user = requireUser(req)
        return reply(200, { settings: withSettingsDefaults(readSettings(dataDir, user.id)), models: modelStore.list(user.id) })
      }

      if (req.method === 'PUT' && p === '/api/v1/settings') {
        const user = requireUser(req)
        const body = await readJsonBody(req)
        const patch = body.settings && typeof body.settings === 'object' ? body.settings : body
        const next = { ...readSettings(dataDir, user.id), ...patch, updatedAt: new Date().toISOString() }
        writeSettings(dataDir, user.id, next)
        return reply(200, { settings: withSettingsDefaults(next) })
      }

      // ---------- 模型与能力（设置 → 模型与能力） ----------
      if (req.method === 'GET' && p === '/api/v1/settings/models') {
        const user = requireUser(req)
        return reply(200, { ok: true, models: modelStore.list(user.id) })
      }

      if (req.method === 'POST' && p === '/api/v1/settings/models') {
        const user = requireUser(req)
        const body = await readJsonBody(req)
        try {
          const model = modelStore.upsert(user.id, body)
          return reply(200, { ok: true, model })
        } catch (err) {
          return reply(400, { ok: false, error: err.message })
        }
      }

      const modelRest = p.startsWith('/api/v1/settings/models/') ? p.slice('/api/v1/settings/models/'.length) : ''
      if (modelRest && modelRest.endsWith('/test') && req.method === 'POST') {
        const user = requireUser(req)
        const id = decodeURIComponent(modelRest.slice(0, -'/test'.length))
        const result = await modelStore.testConnection(user.id, id)
        return reply(200, result)
      }

      if (modelRest && !modelRest.includes('/') && req.method === 'PUT') {
        const user = requireUser(req)
        const id = decodeURIComponent(modelRest)
        const body = await readJsonBody(req)
        try {
          const model = modelStore.upsert(user.id, { ...body, id })
          return reply(200, { ok: true, model })
        } catch (err) {
          return reply(400, { ok: false, error: err.message })
        }
      }

      if (modelRest && !modelRest.includes('/') && req.method === 'DELETE') {
        const user = requireUser(req)
        const removed = modelStore.remove(user.id, decodeURIComponent(modelRest))
        return reply(200, { ok: removed })
      }

      if (req.method === 'GET' && p === '/api/v1/persona') {
        const user = requireUser(req)
        return reply(200, personaView(user))
      }

      if (req.method === 'PUT' && p === '/api/v1/persona') {
        const user = requireUser(req)
        const body = await readJsonBody(req)
        const content = String(body.persona ?? body.content ?? '')
        if (content.length > 20000) return reply(400, { ok: false, error: '人设内容过长' })
        ensureUserDirs(dataDir, user.id)
        fs.writeFileSync(personaFile(dataDir, user.id), content, 'utf8')
        const next = { ...readSettings(dataDir, user.id), updatedAt: new Date().toISOString() }
        if (body.statusStyle !== undefined) next.personaStatusStyle = String(body.statusStyle || 'auto')
        if (body.statusSuffix !== undefined) next.personaStatusSuffix = String(body.statusSuffix || '').slice(0, 16)
        writeSettings(dataDir, user.id, next)
        return reply(200, personaView(user))
      }

      if (req.method === 'GET' && p === '/api/v1/mood') {
        const user = requireUser(req)
        const state = readState(dataDir, user.id)
        const view = evaluateState(state, new Date())
        return reply(200, {
          ok: true,
          mood: Number(state.mood) || 0,
          energy: Number(state.energy) || 0,
          affection: Number(state.affection) || 0,
          special: view.special || '',
          label: view.stateLabel || '',
        })
      }

      if (req.method === 'GET' && p === '/api/v1/devices') {
        const user = requireUser(req)
        const map = new Map()
        for (const d of auth.listDevices(user.id)) {
          map.set(d.id, { deviceId: d.id, name: d.name || '设备', lastSeen: d.lastSeen || null, online: false })
        }
        for (const d of devices.list(user.id)) {
          map.set(d.id, { deviceId: d.id, name: d.name || '设备', lastSeen: d.lastSeen || null, online: true })
        }
        return reply(200, { devices: [...map.values()] })
      }

      if (req.method === 'GET' && p === '/api/v1/app/version') {
        requireUser(req)
        const release = readAppRelease(dataDir)
        if (!release) return reply(200, { ok: true, version: '', url: '', sha256: '', size: 0 })
        return reply(200, {
          ok: true,
          version: release.version,
          versionCode: release.versionCode,
          url: release.url,
          fileName: release.fileName,
          sha256: release.sha256,
          size: release.size,
          publishedAt: release.publishedAt,
        })
      }

      if (req.method === 'GET' && p === '/api/v1/app/download') {
        // 安装包公开下载（与 /app/ 前端静态资源同一级；手机端与浏览器都能直接下）
        const release = readAppRelease(dataDir)
        if (!release) return reply(404, { ok: false, error: '还没有发布 App 版本' })
        const stat = fs.statSync(release.filePath)
        res.writeHead(200, {
          'content-type': 'application/vnd.android.package-archive',
          'content-length': stat.size,
          'content-disposition': `attachment; filename="${release.fileName}"`,
          'cache-control': 'no-cache',
        })
        fs.createReadStream(release.filePath).pipe(res)
        return true
      }

      // ---------- 审批 ----------
      if (req.method === 'GET' && p === '/api/v1/admin/approvals') {
        const user = requireUser(req)
        return reply(200, { approvals: approvals.list(user.id).map(mapApproval) })
      }

      const decideMatch = req.method === 'POST' && p.match(/^\/api\/v1\/admin\/approvals\/([^/]+)\/decide$/)
      if (decideMatch) {
        const user = requireUser(req)
        const body = await readJsonBody(req)
        const approve = body.decision === 'allow' || body.decision === 'approve' || body.approve === true
        const id = decodeURIComponent(decideMatch[1])
        const record = approvals.decide(user.id, id, approve)
        if (!record) return reply(400, { ok: false, error: '审批不存在或已处理' })
        return reply(200, { ok: true, approval: mapApproval(record) })
      }

      // ---------- 日程 / 定时任务（应用页） ----------
      if (req.method === 'GET' && p === '/api/v1/tasks') {
        const user = requireUser(req)
        const schedules = scheduleStore.list(user.id, { includeDone: true, includeCancelled: true }).map(mapSchedule)
        const crons = cronStore.list(user.id).map(cronView)
        return reply(200, { now: new Date().toISOString(), schedules, crons })
      }

      if (req.method === 'POST' && p === '/api/v1/schedules') {
        const user = requireUser(req)
        const body = await readJsonBody(req)
        try {
          const item = scheduleStore.create(user.id, {
            title: body.title,
            startAt: body.startAt,
            remindBeforeMinutes: body.remindBeforeMinutes,
            notes: body.notes,
            priority: body.priority,
            estimatedMinutes: body.estimatedMinutes,
            expectedDoneAt: body.expectedDoneAt,
            autoComplete: body.autoComplete,
          })
          return reply(200, { ok: true, schedule: mapSchedule(item) })
        } catch (err) {
          return reply(400, { ok: false, error: err.message })
        }
      }

      if (req.method === 'PUT' && /^\/api\/v1\/schedules\/[^/]+$/.test(p)) {
        const user = requireUser(req)
        const id = decodeURIComponent(p.slice('/api/v1/schedules/'.length))
        const body = await readJsonBody(req)
        let item = null
        try {
          if (body.status === 'done') {
            item = scheduleStore.markDone(user.id, id, body.outcome || '')
          } else if (body.status === 'cancelled') {
            item = scheduleStore.cancel(user.id, id)
          } else {
            const patch = {}
            if (body.title !== undefined) patch.title = body.title
            if (body.startAt !== undefined) patch.startAt = body.startAt
            if (body.remindBeforeMinutes !== undefined) patch.remindBeforeMinutes = body.remindBeforeMinutes
            if (body.notes !== undefined) patch.notes = body.notes
            if (body.priority !== undefined) patch.priority = body.priority
            if (body.outcome !== undefined) patch.outcome = body.outcome
            if (body.estimatedMinutes !== undefined) patch.estimatedMinutes = body.estimatedMinutes
            if (body.expectedDoneAt !== undefined) patch.expectedDoneAt = body.expectedDoneAt
            if (body.autoComplete !== undefined) patch.autoComplete = body.autoComplete
            if (body.confirmReply !== undefined) patch.confirmReply = body.confirmReply
            if (body.status === 'pending') patch.status = 'pending'
            item = scheduleStore.update(user.id, id, patch)
          }
        } catch (err) {
          return reply(400, { ok: false, error: err.message })
        }
        if (!item) return reply(404, { ok: false, error: '日程不存在' })
        return reply(200, { ok: true, schedule: mapSchedule(item) })
      }

      if (req.method === 'DELETE' && /^\/api\/v1\/schedules\/[^/]+$/.test(p)) {
        const user = requireUser(req)
        const id = decodeURIComponent(p.slice('/api/v1/schedules/'.length))
        if (!scheduleStore.delete(user.id, id)) return reply(404, { ok: false, error: '日程不存在' })
        return reply(200, { ok: true })
      }

      if (req.method === 'POST' && p === '/api/v1/crons') {
        const user = requireUser(req)
        const body = await readJsonBody(req)
        let schedule
        try { schedule = polarisCronSchedule(body.schedule, TZ) } catch (err) { return reply(400, { ok: false, error: err.message }) }
        const job = cronStore.create(user.id, {
          id: body.id ? String(body.id) : null,
          prompt: body.prompt,
          summary: body.summary,
          schedule,
          enabled: body.enabled !== false,
        })
        return reply(200, { ok: true, cron: cronView(job) })
      }

      const cronRest = p.startsWith('/api/v1/crons/') ? p.slice('/api/v1/crons/'.length) : ''
      if (cronRest && cronRest.endsWith('/archive') && req.method === 'GET') {
        const user = requireUser(req)
        const id = decodeURIComponent(cronRest.slice(0, -'/archive'.length))
        const job = cronStore.get(user.id, id)
        if (!job) return reply(404, { ok: false, error: '定时任务不存在' })
        const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 20, 100))
        const archived = readCronArchive(dataDir, user.id, { taskId: job.id, limit })
        let records = archived.map((item) => ({
          at: item.at,
          response: item.response || '',
          request: item.request || job.prompt || '',
          isError: !!item.isError,
          silent: !!item.silent,
        }))
        if (!records.length && job.lastRunAt) {
          records.push({
            at: job.lastRunAt,
            response: job.lastResult === 'running' ? '运行中' : String(job.lastResult || ''),
            request: job.prompt || '',
            isError: false,
            silent: false,
          })
        }
        return reply(200, { records: records.slice(0, limit) })
      }

      if (cronRest && !cronRest.includes('/') && req.method === 'PUT') {
        const user = requireUser(req)
        const id = decodeURIComponent(cronRest)
        const body = await readJsonBody(req)
        const patch = {}
        if (body.summary !== undefined) patch.summary = body.summary
        if (body.prompt !== undefined) patch.prompt = body.prompt
        if (body.enabled !== undefined) patch.enabled = body.enabled
        if (body.schedule !== undefined) {
          try { patch.schedule = polarisCronSchedule(body.schedule, TZ) } catch (err) { return reply(400, { ok: false, error: err.message }) }
        }
        const job = cronStore.update(user.id, id, patch)
        if (!job) return reply(404, { ok: false, error: '定时任务不存在' })
        return reply(200, { ok: true, cron: cronView(job) })
      }

      if (cronRest && !cronRest.includes('/') && req.method === 'DELETE') {
        const user = requireUser(req)
        if (!cronStore.remove(user.id, decodeURIComponent(cronRest))) {
          return reply(404, { ok: false, error: '定时任务不存在' })
        }
        return reply(200, { ok: true })
      }

      // ---------- 账本（Polaris 暂无账本数据源：返回空月，页面显示「这个月没有账目」） ----------
      if (req.method === 'GET' && p === '/api/v1/ledger') {
        const user = requireUser(req)
        return reply(200, { ok: true, ...ledgerStore.view(user.id, String(url.searchParams.get('month') || '')) })
      }

      // ---------- 用量 ----------
      if (req.method === 'GET' && p === '/api/v1/usage/pricing') {
        const user = requireUser(req)
        return reply(200, { pricing: readPricing(dataDir, user.id) })
      }

      if (req.method === 'PUT' && p === '/api/v1/usage/pricing') {
        const user = requireUser(req)
        const body = await readJsonBody(req)
        const pricing = {
          input: Number(body.input) || 0,
          output: Number(body.output) || 0,
          cacheRead: Number(body.cacheRead) || 0,
          cacheWrite: Number(body.cacheWrite) || 0,
          currency: body.currency === 'CNY' ? 'CNY' : 'USD',
        }
        ensureUserDirs(dataDir, user.id)
        fs.writeFileSync(path.join(appDir(dataDir, user.id), 'pricing.json'), JSON.stringify(pricing, null, 2), 'utf8')
        return reply(200, { pricing })
      }

      if (req.method === 'GET' && p === '/api/v1/usage/summary') {
        const user = requireUser(req)
        const { fromMs, toMs } = parseRange(url)
        const pricing = readPricing(dataDir, user.id)
        const rows = readUsageRows(usageStore, dataDir, user.id, { fromMs, toMs })
        const messageLimit = Number(url.searchParams.get('messageLimit')) || 20
        const summary = buildUsageSummary(user.id, rows, { pricing, runStore, messageLimit })
        return reply(200, { summary })
      }

      if (req.method === 'GET' && p === '/api/v1/usage/messages') {
        const user = requireUser(req)
        const { fromMs, toMs } = parseRange(url)
        const pricing = readPricing(dataDir, user.id)
        const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 20, 100))
        const beforeRaw = url.searchParams.get('before')
        const beforeMs = beforeRaw ? Date.parse(beforeRaw) : NaN
        let rows = readUsageRows(usageStore, dataDir, user.id, { fromMs, toMs })
        const messageTotal = rows.length
        rows = rows.slice().reverse()
        if (Number.isFinite(beforeMs)) rows = rows.filter((r) => (Date.parse(r.ts) || 0) < beforeMs)
        const page = rows.slice(0, limit)
        const messages = page.map((row) => usageMessageOf(user.id, row, pricing, runStore))
        return reply(200, {
          messages,
          hasMore: rows.length > page.length,
          nextBefore: page.length ? page[page.length - 1].firstTs : null,
          messageTotal,
        })
      }

      if (req.method === 'GET' && p === '/api/v1/usage/message') {
        const user = requireUser(req)
        const turnId = String(url.searchParams.get('turnId') || '')
        if (!turnId) return reply(400, { ok: false, error: '缺少 turnId' })
        const pricing = readPricing(dataDir, user.id)
        const row = readUsageRows(usageStore, dataDir, user.id).find((r) => r.runId === turnId)
        if (!row) return reply(200, { records: [] })
        const tokens = rowTokens(row)
        const record = {
          model: row.model || 'unknown',
          ts: row.ts,
          level: 'message',
          status: 'ok',
          tools: [],
          ...tokens,
        }
        const cost = estimateCost(tokens, pricing)
        if (cost != null) record.estimatedCost = cost
        return reply(200, { records: [record] })
      }

      // ---------- 工具（内置 + 用户工具 + 外接工具；设置页启停/配置） ----------
      if (req.method === 'GET' && p === '/api/v1/tools') {
        const user = requireUser(req)
        const q = String(url.searchParams.get('q') || '').trim()
        const list = listCatalog({ ...catalogFor(user), query: q })
        return reply(200, { tools: list })
      }

      const toolMatch = p.match(/^\/api\/v1\/tools\/([^/]+)$/)
      if (toolMatch && req.method === 'GET') {
        const user = requireUser(req)
        const id = decodeURIComponent(toolMatch[1])
        const tool = getCatalogTool({ ...catalogFor(user), id })
        if (!tool) return reply(404, { ok: false, error: '工具不存在' })
        return reply(200, { tool })
      }

      if (toolMatch && req.method === 'PUT') {
        const user = requireUser(req)
        const id = decodeURIComponent(toolMatch[1])
        const body = await readJsonBody(req)
        const tool = updateCatalogTool({ ...catalogFor(user), id, body })
        return reply(200, { ok: true, tool })
      }

      if (req.method === 'POST' && p === '/api/v1/image-feedback') {
        requireUser(req)
        return reply(200, { ok: true })
      }

      return reply(404, { ok: false, error: '接口不存在' })
    } catch (err) {
      const status = Number(err?.status) || 400
      if (!res.headersSent) sendJson(res, status, { ok: false, error: err?.message || '请求失败' })
      return true
    }
  }
}

/**
 * 会话存储（JSONL）
 *
 * 设计：
 *   - 每用户一条默认会话 'default'，接口按多会话预留
 *   - 消息 append-only；seq 单调递增
 *   - messageId 幂等：重复提交返回已有消息
 *   - agentSessionId 与显示会话分离（压缩换挡用）
 */
import fs from 'node:fs'
import {
  ensureUserDirs,
  sessionsDir,
  sessionsIndexFile,
  sessionMetaFile,
  sessionMessagesFile,
} from './paths.mjs'
import { readJson, writeJson, appendJsonl, readJsonl, ensureDir } from './json-store.mjs'
import { newId } from '../../packages/shared/ids.mjs'

const DEFAULT_SESSION_ID = 'default'

function nowIso() {
  return new Date().toISOString()
}

export class SessionStore {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.cache = new Map() // key -> { messages, seq }
  }

  _key(userId, sessionId) {
    return `${userId}:${sessionId}`
  }

  _dir(userId) {
    ensureUserDirs(this.dataDir, userId)
    return sessionsDir(this.dataDir, userId)
  }

  _readIndex(userId) {
    const index = readJson(sessionsIndexFile(this.dataDir, userId), { version: 1, sessions: [] })
    const currentSessionId = index.currentSessionId || DEFAULT_SESSION_ID
    const rows = Array.isArray(index.sessions) ? index.sessions : []
    return { version: 1, currentSessionId, sessions: rows }
  }

  _writeIndex(userId, index) {
    writeJson(sessionsIndexFile(this.dataDir, userId), index)
  }

  list(userId) {
    this._dir(userId)
    return this._readIndex(userId).sessions
  }

  /** 当前会话 ID：currentSessionId 存在且合法时用它，否则默认会话 */
  getCurrentId(userId) {
    this.ensure(userId, DEFAULT_SESSION_ID)
    const index = this._readIndex(userId)
    const valid = index.currentSessionId && index.sessions.some((s) => s.id === index.currentSessionId)
    const current = valid ? index.currentSessionId : DEFAULT_SESSION_ID
    if (index.currentSessionId !== current) {
      index.currentSessionId = current
      this._writeIndex(userId, index)
    }
    return current
  }

  /** 切换当前会话（会话不存在时自动创建） */
  setCurrent(userId, sessionId) {
    const id = String(sessionId || '').trim()
    if (!id) return null
    this.ensure(userId, id)
    const index = this._readIndex(userId)
    if (!index.sessions.some((s) => s.id === id)) return null
    index.currentSessionId = id
    this._writeIndex(userId, index)
    return this.get(userId, id)
  }

  /** 新建会话并设为当前会话 */
  create(userId, { name = '新会话' } = {}) {
    const id = newId('s')
    this.ensure(userId, id)
    const meta = this.updateMeta(userId, id, { name: String(name || '').trim().slice(0, 40) || '新会话' })
    this.setCurrent(userId, id)
    return meta
  }

  ensure(userId, sessionId = DEFAULT_SESSION_ID) {
    this._dir(userId)
    const metaFile = sessionMetaFile(this.dataDir, userId, sessionId)
    let meta = readJson(metaFile, null)
    if (!meta) {
      meta = {
        id: sessionId,
        name: sessionId === DEFAULT_SESSION_ID ? '默认会话' : sessionId,
        // SDK 的会话 ID 在首次 query init 后才有；不要预生成假 ID，否则 resume 会失败
        agentSessionId: null,
        seq: 0,
        createdAt: nowIso(),
        lastActiveAt: nowIso(),
        digest: null,
      }
      writeJson(metaFile, meta)
    }
    const index = this._readIndex(userId)
    if (!index.sessions.some((s) => s.id === sessionId)) {
      index.sessions.push({ id: sessionId, name: meta.name, createdAt: meta.createdAt, lastActiveAt: meta.lastActiveAt })
      this._writeIndex(userId, index)
    }
    return meta
  }

  get(userId, sessionId = DEFAULT_SESSION_ID) {
    return this.ensure(userId, sessionId)
  }

  _loadMessages(userId, sessionId) {
    const key = this._key(userId, sessionId)
    if (this.cache.has(key)) return this.cache.get(key)
    const messages = readJsonl(sessionMessagesFile(this.dataDir, userId, sessionId))
    const seq = messages.length ? messages[messages.length - 1].seq : 0
    const entry = { messages, seq }
    this.cache.set(key, entry)
    return entry
  }

  append(userId, sessionId, input) {
    const meta = this.get(userId, sessionId)
    const key = this._key(userId, sessionId)
    const entry = this._loadMessages(userId, sessionId)

    if (input.messageId) {
      const existing = entry.messages.find((m) => m.messageId === input.messageId)
      if (existing) return existing
    }

    const seq = Math.max(meta.seq || 0, entry.seq || 0) + 1
    const msg = {
      id: input.id || newId('msg'),
      messageId: input.messageId || null,
      seq,
      type: input.type || 'assistant',
      role: input.role || input.type || 'assistant',
      text: String(input.text ?? ''),
      attachments: input.attachments || [],
      sourceDevice: input.sourceDevice || null,
      toolCallId: input.toolCallId || null,
      toolName: input.toolName || null,
      meta: input.meta || null,
      timestamp: input.timestamp || nowIso(),
    }
    appendJsonl(sessionMessagesFile(this.dataDir, userId, sessionId), msg)
    entry.messages.push(msg)
    entry.seq = seq
    writeJson(sessionMetaFile(this.dataDir, userId, sessionId), {
      ...meta,
      seq,
      lastActiveAt: msg.timestamp,
    })
    const index = this._readIndex(userId)
    const item = index.sessions.find((s) => s.id === sessionId)
    if (item) item.lastActiveAt = msg.timestamp
    this._writeIndex(userId, index)
    return msg
  }

  history(userId, sessionId = DEFAULT_SESSION_ID, { limit = 80, afterSeq = 0 } = {}) {
    const entry = this._loadMessages(userId, sessionId)
    let rows = afterSeq > 0 ? entry.messages.filter((m) => m.seq > afterSeq) : entry.messages
    if (limit > 0) rows = rows.slice(-limit)
    return rows
  }

  since(userId, sessionId, lastSeq = 0, limit = 200) {
    return this._loadMessages(userId, sessionId)
      .messages.filter((m) => m.seq > lastSeq)
      .slice(0, limit)
  }

  updateMeta(userId, sessionId, patch) {
    const meta = this.get(userId, sessionId)
    const next = { ...meta, ...patch, id: sessionId }
    writeJson(sessionMetaFile(this.dataDir, userId, sessionId), next)
    if (patch.name !== undefined) {
      const index = this._readIndex(userId)
      const item = index.sessions.find((s) => s.id === sessionId)
      if (item) {
        item.name = next.name
        this._writeIndex(userId, index)
      }
    }
    return next
  }

  setAgentSessionId(userId, sessionId, agentSessionId) {
    return this.updateMeta(userId, sessionId, { agentSessionId })
  }

  stats(userId, sessionId = DEFAULT_SESSION_ID) {
    const entry = this._loadMessages(userId, sessionId)
    return { count: entry.messages.length, lastSeq: entry.seq }
  }
}

export { DEFAULT_SESSION_ID }

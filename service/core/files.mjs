/**
 * 用户文件收发（inbox / outbox / sent）
 *
 * 传输（HTTP 上传/下载）在 http-api.mjs；本模块只管存储、索引与清理。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  userDir,
  ensureUserDirs,
  inboxDir,
  outboxDir,
  sentDir,
} from './paths.mjs'
import { readJson, writeJson, ensureDir } from './json-store.mjs'
import { newId } from '../../packages/shared/ids.mjs'

const INBOX_KEEP_DAYS = 30
const SENT_KEEP_DAYS = 30

function nowIso() {
  return new Date().toISOString()
}

export function sanitizeFileName(name) {
  const base = path.basename(String(name || 'file'))
  const cleaned = base
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
  return (cleaned || 'file').slice(0, 100)
}

function mimeOf(name) {
  const ext = path.extname(name).toLowerCase()
  const map = {
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.pdf': 'application/pdf',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }
  return map[ext] || 'application/octet-stream'
}

export class FileStore {
  constructor(dataDir, { maxUploadMb = 50 } = {}) {
    this.dataDir = dataDir
    this.maxUploadMb = maxUploadMb
  }

  _indexFile(userId) {
    ensureUserDirs(this.dataDir, userId)
    return path.join(userDir(this.dataDir, userId), 'files', 'index.json')
  }

  _read(userId) {
    const data = readJson(this._indexFile(userId), { version: 1, items: [] })
    return Array.isArray(data.items) ? data : { version: 1, items: [] }
  }

  _write(userId, data) {
    writeJson(this._indexFile(userId), data)
  }

  _store(userId, box, name, buffer, extra = {}) {
    const safe = sanitizeFileName(name)
    const id = newId('file')
    const dir = box === 'outbox' ? outboxDir(this.dataDir, userId) : inboxDir(this.dataDir, userId)
    ensureDir(dir)
    const stored = `${Date.now()}-${id}-${safe}`
    const abs = path.join(dir, stored)
    fs.writeFileSync(abs, buffer)
    const entry = {
      id,
      name: safe,
      box,
      size: buffer.length,
      mime: mimeOf(safe),
      stored,
      createdAt: nowIso(),
      ...extra,
    }
    const data = this._read(userId)
    data.items.push(entry)
    this._write(userId, data)
    return entry
  }

  saveInbound(userId, { name, buffer, kind = 'inbox', messageId = null } = {}) {
    if (!Buffer.isBuffer(buffer)) throw new Error('buffer required')
    if (buffer.length > this.maxUploadMb * 1024 * 1024) throw new Error('FILE_TOO_LARGE')
    return this._store(userId, 'inbox', name, buffer, { kind, messageId })
  }

  saveOutbound(userId, { name, buffer, kind = 'outbox' } = {}) {
    if (!Buffer.isBuffer(buffer)) throw new Error('buffer required')
    return this._store(userId, 'outbox', name, buffer, { kind })
  }

  get(userId, fileId) {
    const entry = this._read(userId).items.find((item) => item.id === fileId)
    if (!entry) return null
    const dir = entry.box === 'outbox' ? outboxDir(this.dataDir, userId) : inboxDir(this.dataDir, userId)
    const abs = path.join(dir, entry.stored)
    if (!fs.existsSync(abs)) return null
    return { ...entry, path: abs }
  }

  list(userId, { box = null, limit = 100 } = {}) {
    return this._read(userId).items
      .filter((item) => !box || item.box === box)
      .slice(-limit)
      .reverse()
  }

  /** 移动到 sent（出站文件发送后调用） */
  archiveOutbound(userId, fileId) {
    const entry = this.get(userId, fileId)
    if (!entry || entry.box !== 'outbox') return false
    const targetDir = sentDir(this.dataDir, userId)
    ensureDir(targetDir)
    const target = path.join(targetDir, entry.stored)
    try { fs.renameSync(entry.path, target) } catch { return false }
    const data = this._read(userId)
    const row = data.items.find((item) => item.id === fileId)
    if (row) {
      row.box = 'sent'
      row.archivedAt = nowIso()
    }
    this._write(userId, data)
    return true
  }

  cleanup(userId, now = new Date()) {
    const data = this._read(userId)
    const keep = []
    for (const item of data.items) {
      const ageDays = (now.getTime() - new Date(item.createdAt).getTime()) / 86400000
      const limit = item.box === 'sent' ? SENT_KEEP_DAYS : INBOX_KEEP_DAYS
      if (ageDays > limit) {
        const dir = item.box === 'sent'
          ? sentDir(this.dataDir, userId)
          : item.box === 'outbox'
            ? outboxDir(this.dataDir, userId)
            : inboxDir(this.dataDir, userId)
        try { fs.rmSync(path.join(dir, item.stored), { force: true }) } catch {}
        continue
      }
      keep.push(item)
    }
    if (keep.length !== data.items.length) {
      data.items = keep
      this._write(userId, data)
    }
  }

  _filesRoot(userId) {
    return path.join(userDir(this.dataDir, userId), 'files')
  }
}

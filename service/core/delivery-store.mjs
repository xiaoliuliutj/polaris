/**
 * 投递队列（离线排队、在线推送、重连补发）
 *
 * 每条投递 = 一条用户可见通知；会话消息另行落盘，二者通过 meta 关联。
 */
import path from 'node:path'
import { userDir, ensureUserDirs } from './paths.mjs'
import { readJson, writeJson } from './json-store.mjs'
import { newId } from '../../packages/shared/ids.mjs'

function nowIso() {
  return new Date().toISOString()
}

export class DeliveryStore {
  constructor(dataDir, { queueMax = 1000 } = {}) {
    this.dataDir = dataDir
    this.queueMax = queueMax
  }

  _file(userId) {
    ensureUserDirs(this.dataDir, userId)
    return path.join(userDir(this.dataDir, userId), 'delivery.json')
  }

  _read(userId) {
    const data = readJson(this._file(userId), { version: 1, items: [] })
    return Array.isArray(data.items) ? data : { version: 1, items: [] }
  }

  _write(userId, data) {
    writeJson(this._file(userId), data)
  }

  enqueue(userId, { kind = 'message', content, meta = null, deviceId = null } = {}) {
    const data = this._read(userId)
    const item = {
      id: newId('del'),
      kind,
      content: String(content || ''),
      deviceId,
      status: 'queued',
      createdAt: nowIso(),
      sentAt: null,
      meta,
    }
    data.items.push(item)
    if (data.items.length > this.queueMax) {
      data.items = data.items.filter((i) => i.status !== 'sent').slice(-this.queueMax)
    }
    this._write(userId, data)
    return item
  }

  pending(userId) {
    return this._read(userId).items.filter((i) => i.status === 'queued')
  }

  markSent(userId, ids) {
    const set = new Set(ids)
    const data = this._read(userId)
    for (const item of data.items) {
      if (set.has(item.id)) {
        item.status = 'sent'
        item.sentAt = nowIso()
      }
    }
    this._write(userId, data)
  }

  list(userId, limit = 100) {
    return this._read(userId).items.slice(-limit)
  }
}

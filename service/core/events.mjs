/**
 * 客户端事件广播（按 userId 隔离）
 * 事件格式：{ type, ...data, ts }
 */
export class EventHub {
  constructor() {
    this.clients = new Map() // userId -> Set<ws>
  }

  add(userId, ws) {
    if (!this.clients.has(userId)) this.clients.set(userId, new Set())
    this.clients.get(userId).add(ws)
  }

  remove(userId, ws) {
    const set = this.clients.get(userId)
    if (!set) return
    set.delete(ws)
    if (!set.size) this.clients.delete(userId)
  }

  send(ws, type, data = {}) {
    try {
      ws.send(JSON.stringify({ type, ...data, ts: Date.now() }))
    } catch {}
  }

  emit(userId, type, data = {}) {
    const set = this.clients.get(userId)
    if (!set?.size) return
    const payload = JSON.stringify({ type, ...data, ts: Date.now() })
    for (const ws of set) {
      try { ws.send(payload) } catch {}
    }
  }

  count() {
    let n = 0
    for (const set of this.clients.values()) n += set.size
    return n
  }

  hasClients(userId) {
    return (this.clients.get(userId)?.size || 0) > 0
  }
}

/**
 * 客户端事件广播（按 userId 隔离）
 * 事件格式：{ type, ...data, ts }
 *
 * 两条分发路径：
 *   - clients：WS 连接（add/remove），emit 时发 JSON 帧
 *   - listeners：进程内订阅（on/off，协议适配层用），emit 时回调事件对象
 * 两条路径都计入 hasClients（影响 scheduler.flush 的 delivery 补发语义）。
 */
export class EventHub {
  constructor() {
    this.clients = new Map() // userId -> Set<ws>
    this.listeners = new Map() // userId -> Set<fn>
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

  on(userId, fn) {
    if (!this.listeners.has(userId)) this.listeners.set(userId, new Set())
    this.listeners.get(userId).add(fn)
    return () => this.off(userId, fn)
  }

  off(userId, fn) {
    const set = this.listeners.get(userId)
    if (!set) return
    set.delete(fn)
    if (!set.size) this.listeners.delete(userId)
  }

  send(ws, type, data = {}) {
    try {
      ws.send(JSON.stringify({ type, ...data, ts: Date.now() }))
    } catch {}
  }

  emit(userId, type, data = {}) {
    const event = { type, ...data, ts: Date.now() }
    const set = this.clients.get(userId)
    if (set?.size) {
      const payload = JSON.stringify(event)
      for (const ws of set) {
        try { ws.send(payload) } catch {}
      }
    }
    const listeners = this.listeners.get(userId)
    if (listeners?.size) {
      for (const fn of listeners) {
        try { fn(event) } catch {}
      }
    }
  }

  count() {
    let n = 0
    for (const set of this.clients.values()) n += set.size
    return n
  }

  hasClients(userId) {
    // 进程内订阅（协议适配层连接）也算在线客户端：离线投递/补发对它们同样生效
    return (this.clients.get(userId)?.size || 0) + (this.listeners.get(userId)?.size || 0) > 0
  }
}

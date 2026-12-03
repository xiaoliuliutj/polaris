/**
 * 设备连接与工具路由
 *
 * 负责：
 *   - 在线设备注册表
 *   - 工具调用路由（显式 > 来源 > 唯一 > 报错）
 *   - 执行会话转发
 *   - 设备断线时清理未完成调用
 *
 * 不负责：认证（由 AuthStore 完成）、客户端事件（由 EventHub 完成）。
 */
import { ERROR_CODES, makeError } from '../../packages/shared/errors.mjs'
import { newId } from '../../packages/shared/ids.mjs'

const DEFAULT_CALL_TIMEOUT_MS = 15000

export class DeviceManager {
  constructor({ onDevicesChanged = null } = {}) {
    this.devices = new Map() // deviceId -> device
    this.pending = new Map() // callId -> { resolve, reject, timer, deviceId, userId }
    this.execs = new Map() // execId -> { userId, deviceId, ws, client }
    this.onDevicesChanged = onDevicesChanged
  }

  register(conn, { userId, deviceId, name, caps = [], platform = '' }) {
    const existing = this.devices.get(deviceId)
    if (existing?.ws && existing.ws !== conn) {
      try { existing.ws.close() } catch {}
    }
    const device = {
      id: deviceId,
      name: name || deviceId,
      caps: Array.isArray(caps) ? caps : [],
      platform,
      ws: conn,
      userId,
      lastSeen: Date.now(),
      online: true,
    }
    this.devices.set(deviceId, device)
    this.onDevicesChanged?.(userId)
    return device
  }

  unregister(conn) {
    let changedUser = null
    for (const [id, device] of this.devices) {
      if (device.ws !== conn) continue
      this.devices.delete(id)
      changedUser = device.userId
      this.failForDevice(id, ERROR_CODES.DEVICE_OFFLINE)
    }
    if (changedUser) this.onDevicesChanged?.(changedUser)
  }

  touch(conn) {
    for (const device of this.devices.values()) {
      if (device.ws === conn) device.lastSeen = Date.now()
    }
  }

  get(userId, deviceId) {
    const device = this.devices.get(deviceId)
    return device && device.userId === userId ? device : null
  }

  list(userId) {
    return [...this.devices.values()]
      .filter((d) => d.userId === userId && d.online)
      .map((d) => ({
        id: d.id,
        name: d.name,
        platform: d.platform,
        caps: d.caps,
        online: d.online,
        lastSeen: new Date(d.lastSeen).toISOString(),
      }))
  }

  snapshot(userId) {
    return this.list(userId)
  }

  _candidates(userId, tool, { target = null, sourceDevice = null } = {}) {
    let list = [...this.devices.values()].filter(
      (d) => d.userId === userId && d.online && d.caps.includes(tool)
    )
    if (target) list = list.filter((d) => d.id === target)
    if (!list.length) return []
    if (!target && sourceDevice) {
      const source = list.find((d) => d.id === sourceDevice)
      if (source) return [source, ...list.filter((d) => d !== source)]
    }
    return list
  }

  /** 调用设备工具，返回 Promise；超时/断线转成统一错误。 */
  call(userId, tool, args = {}, options = {}) {
    const candidates = this._candidates(userId, tool, options)
    const device = candidates[0]
    if (!device) {
      const anyOnline = [...this.devices.values()].some((d) => d.userId === userId && d.online)
      if (options.target) {
        return Promise.reject(makeError(ERROR_CODES.DEVICE_OFFLINE, '目标设备不在线', { details: { deviceId: options.target } }))
      }
      if (!anyOnline) {
        return Promise.reject(makeError(ERROR_CODES.DEVICE_OFFLINE, '没有在线设备', { retryable: true, retryAfterMs: 3000 }))
      }
      return Promise.reject(makeError(ERROR_CODES.DEVICE_CAPABILITY_MISSING, `没有设备具备能力：${tool}`, { details: { tool } }))
    }

    const callId = newId('call')
    const timeoutMs = Number(options.timeoutMs || DEFAULT_CALL_TIMEOUT_MS)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(callId)
        reject(makeError(ERROR_CODES.TOOL_TIMEOUT, `工具调用超时：${tool}`, { retryable: true }))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(callId, { resolve, reject, timer, deviceId: device.id, userId, tool })
      try {
        device.ws.send(JSON.stringify({ type: 'call', callId, tool, args }))
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(callId)
        reject(makeError(ERROR_CODES.DEVICE_OFFLINE, '设备连接已断开', { cause: err }))
      }
    })
  }

  handleResult(conn, msg) {
    const p = this.pending.get(msg.callId)
    if (!p) return
    clearTimeout(p.timer)
    this.pending.delete(msg.callId)
    if (msg.ok) p.resolve(msg.data)
    else {
      p.reject(makeError(ERROR_CODES.TOOL_EXEC_FAILED, String(msg.error || '工具执行失败'), {
        details: { tool: p.tool, deviceId: p.deviceId },
      }))
    }
  }

  execStart(userId, msg, client = null) {
    const candidates = [...this.devices.values()].filter(
      (d) => d.userId === userId && d.online && d.caps.includes('exec')
    )
    let list = msg.target ? candidates.filter((d) => d.id === msg.target) : candidates
    const device = list[0]
    if (!device) {
      throw makeError(msg.target ? ERROR_CODES.DEVICE_OFFLINE : ERROR_CODES.DEVICE_CAPABILITY_MISSING, '没有可执行命令的设备')
    }
    const execId = newId('exec')
    this.execs.set(execId, { userId, deviceId: device.id, ws: device.ws, client })
    device.ws.send(JSON.stringify({
      type: 'exec.start',
      execId,
      cmd: msg.cmd,
      cwd: msg.cwd,
      timeoutMs: msg.timeoutMs,
    }))
    return { execId, deviceId: device.id }
  }

  execControl(userId, msg) {
    const exec = this.execs.get(msg.execId)
    if (!exec || exec.userId !== userId) return false
    try { exec.ws.send(JSON.stringify(msg)) } catch {}
    return true
  }

  handleExecEvent(conn, msg) {
    const exec = this.execs.get(msg.execId)
    if (!exec || exec.ws !== conn) return
    exec.client?.send(JSON.stringify(msg))
    if (msg.type === 'exec.exit') this.execs.delete(msg.execId)
  }

  failForDevice(deviceId, reason) {
    for (const [callId, p] of this.pending) {
      if (p.deviceId !== deviceId) continue
      clearTimeout(p.timer)
      this.pending.delete(callId)
      p.reject(makeError(reason, '设备已离线'))
    }
    for (const [execId, exec] of this.execs) {
      if (exec.deviceId !== deviceId) continue
      this.execs.delete(execId)
      try {
        exec.client?.send(JSON.stringify({ type: 'exec.exit', execId, error: reason }))
      } catch {}
    }
  }

  failForClient(client) {
    for (const [execId, exec] of this.execs) {
      if (exec.client !== client) continue
      try { exec.ws.send(JSON.stringify({ type: 'exec.cancel', execId })) } catch {}
      this.execs.delete(execId)
    }
  }

  stats() {
    return { onlineDevices: this.devices.size, pendingCalls: this.pending.size, activeExecs: this.execs.size }
  }
}

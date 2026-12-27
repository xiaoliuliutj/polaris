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
const WRITE_TOOLS = new Set(['fs.write', 'exec.run'])

export class DeviceManager {
  constructor({ onDevicesChanged = null, locks = null, localExec = null } = {}) {
    this.devices = new Map() // deviceId -> device
    this.pending = new Map() // callId -> { resolve, reject, timer, deviceId, userId, workspaceId, lockRunId }
    this.execs = new Map() // execId -> { userId, deviceId, ws, client, workspaceId, lockRunId }
    this.onDevicesChanged = onDevicesChanged
    this.locks = locks
    this.localExec = localExec
  }

  register(conn, { userId, deviceId, name, caps = [], platform = '', workspaceId = null, workspaceName = '' }) {
    const existing = this.devices.get(deviceId)
    if (existing?.ws && existing.ws !== conn) {
      try { existing.ws.close() } catch {}
    }
    const device = {
      id: deviceId,
      name: name || deviceId,
      caps: Array.isArray(caps) ? caps : [],
      platform,
      workspaceId: workspaceId || null,
      workspaceName: workspaceName || '',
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
        workspaceId: d.workspaceId,
        workspaceName: d.workspaceName,
        caps: d.caps,
        online: d.online,
        lastSeen: new Date(d.lastSeen).toISOString(),
      }))
  }

  snapshot(userId) {
    return this.list(userId)
  }

  _candidates(userId, tool, { target = null, sourceDevice = null, preferred = null } = {}) {
    let list = [...this.devices.values()].filter(
      (d) => d.userId === userId && d.online && d.caps.includes(tool)
    )
    if (target) list = list.filter((d) => d.id === target)
    if (!list.length) return []
    // 软偏好（会话默认设备）：它有这个能力时优先；没有就按能力匹配找其他在线设备，
    // 不能因为「默认设备不干这个」就报成设备离线（如默认设备是 PC、但工具要手机定位）
    if (!target && preferred) {
      const pref = list.find((d) => d.id === preferred)
      if (pref) return [pref, ...list.filter((d) => d !== pref)]
    }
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
      return Promise.reject(makeError(ERROR_CODES.DEVICE_CAPABILITY_MISSING, `没有在线设备具备能力：${tool}（需要该能力的设备可能不在线）`, { details: { tool } }))
    }

    const callId = newId('call')
    const timeoutMs = Number(options.timeoutMs || DEFAULT_CALL_TIMEOUT_MS)
    const needsLock = WRITE_TOOLS.has(tool)
    const lockRunId = options.runId || callId
    const holdLock = needsLock && !!options.runId
    if (needsLock && this.locks) {
      try {
        this.locks.acquire(userId, device.workspaceId, { runId: lockRunId, deviceId: device.id })
      } catch (err) {
        return Promise.reject(err)
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(callId)
        if (!holdLock) this._releaseLock(userId, device.workspaceId, lockRunId)
        reject(makeError(ERROR_CODES.TOOL_TIMEOUT, `工具调用超时：${tool}`, { retryable: true }))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(callId, {
        resolve,
        reject,
        timer,
        deviceId: device.id,
        userId,
        tool,
        workspaceId: needsLock ? device.workspaceId : null,
        lockRunId: needsLock ? lockRunId : null,
        holdLock,
      })
      try {
        device.ws.send(JSON.stringify({ type: 'call', callId, tool, args }))
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(callId)
        if (!holdLock) this._releaseLock(userId, device.workspaceId, lockRunId)
        reject(makeError(ERROR_CODES.DEVICE_OFFLINE, '设备连接已断开', { cause: err }))
      }
    })
  }

  _releaseLock(userId, workspaceId, runId) {
    if (!this.locks || !workspaceId || !runId) return
    try { this.locks.release(userId, workspaceId, runId) } catch {}
  }

  /** Run 结束时释放该 Run 持有的所有工作区锁。 */
  releaseRun(userId, runId) {
    if (!this.locks || !runId) return 0
    return this.locks.releaseByRun(userId, runId)
  }

  handleResult(conn, msg) {
    const p = this.pending.get(msg.callId)
    if (!p) return
    clearTimeout(p.timer)
    this.pending.delete(msg.callId)
    if (!p.holdLock) this._releaseLock(p.userId, p.workspaceId, p.lockRunId)
    if (msg.ok) p.resolve(msg.data)
    else {
      p.reject(makeError(ERROR_CODES.TOOL_EXEC_FAILED, String(msg.error || '工具执行失败'), {
        details: { tool: p.tool, deviceId: p.deviceId },
      }))
    }
  }

  execStart(userId, msg, client = null) {
    // local-first：天枢本地执行器可用且未指定目标设备时，在服务端本地执行
    if (this.localExec && !msg.target && this.localExec.available()) {
      return this.localExec.startSession({ userId, msg, client })
    }
    const candidates = [...this.devices.values()].filter(
      (d) => d.userId === userId && d.online && d.caps.includes('exec')
    )
    let list = msg.target ? candidates.filter((d) => d.id === msg.target) : candidates
    const device = list[0]
    if (!device) {
      throw makeError(msg.target ? ERROR_CODES.DEVICE_OFFLINE : ERROR_CODES.DEVICE_CAPABILITY_MISSING, '没有可执行命令的设备')
    }
    const execId = newId('exec')
    const lockRunId = `exec:${execId}`
    if (this.locks) {
      this.locks.acquire(userId, device.workspaceId, { runId: lockRunId, deviceId: device.id })
    }
    this.execs.set(execId, {
      userId,
      deviceId: device.id,
      ws: device.ws,
      client,
      workspaceId: device.workspaceId || null,
      lockRunId,
    })
    try {
      device.ws.send(JSON.stringify({
        type: 'exec.start',
        execId,
        cmd: msg.cmd,
        cwd: msg.cwd,
        timeoutMs: msg.timeoutMs,
      }))
    } catch (err) {
      this.execs.delete(execId)
      this._releaseLock(userId, device.workspaceId, lockRunId)
      throw makeError(ERROR_CODES.DEVICE_OFFLINE, '设备连接已断开', { cause: err })
    }
    return { execId, deviceId: device.id }
  }

  execControl(userId, msg) {
    if (this.localExec && this.localExec.isLocalExec(msg.execId)) {
      return this.localExec.controlSession(userId, msg)
    }
    const exec = this.execs.get(msg.execId)
    if (!exec || exec.userId !== userId) return false
    try { exec.ws.send(JSON.stringify(msg)) } catch {}
    return true
  }

  handleExecEvent(conn, msg) {
    const exec = this.execs.get(msg.execId)
    if (!exec || exec.ws !== conn) return
    exec.client?.send(JSON.stringify(msg))
    if (msg.type === 'exec.exit') {
      this.execs.delete(msg.execId)
      this._releaseLock(exec.userId, exec.workspaceId, exec.lockRunId)
    }
  }

  failForDevice(deviceId, reason) {
    for (const [callId, p] of this.pending) {
      if (p.deviceId !== deviceId) continue
      clearTimeout(p.timer)
      this.pending.delete(callId)
      this._releaseLock(p.userId, p.workspaceId, p.lockRunId)
      p.reject(makeError(reason, '设备已离线'))
    }
    for (const [execId, exec] of this.execs) {
      if (exec.deviceId !== deviceId) continue
      this.execs.delete(execId)
      this._releaseLock(exec.userId, exec.workspaceId, exec.lockRunId)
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
      this._releaseLock(exec.userId, exec.workspaceId, exec.lockRunId)
    }
    this.localExec?.cancelForClient?.(client)
  }

  stats() {
    return { onlineDevices: this.devices.size, pendingCalls: this.pending.size, activeExecs: this.execs.size }
  }
}

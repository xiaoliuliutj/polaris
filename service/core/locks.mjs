/**
 * 工作区写锁
 *
 * 同一用户、同一工作区同时只允许一个写操作；带 TTL，进程崩溃/设备离线自动过期。
 * 锁粒度：一次写工具调用（fs.write / exec.run）或一个 exec 会话。
 */
import { ERROR_CODES, makeError } from '../../packages/shared/errors.mjs'

export class WorkspaceLockManager {
  constructor({ ttlMs = 60000 } = {}) {
    this.ttlMs = ttlMs
    this.locks = new Map() // `${userId}:${workspaceId}` -> lock
  }

  _key(userId, workspaceId) {
    return `${userId}:${workspaceId}`
  }

  acquire(userId, workspaceId, { runId = null, deviceId = null, ttlMs = this.ttlMs } = {}) {
    if (!workspaceId) {
      throw makeError(ERROR_CODES.TASK_WORKSPACE_LOCKED, '设备未上报工作区，无法加写锁')
    }
    this.sweep()
    const key = this._key(userId, workspaceId)
    const existing = this.locks.get(key)
    const now = Date.now()
    if (existing && existing.expiresAt > now && existing.runId !== runId) {
      throw makeError(ERROR_CODES.TASK_WORKSPACE_LOCKED, '工作区正在被其他任务写入', {
        details: {
          workspaceId,
          holderRunId: existing.runId,
          holderDeviceId: existing.deviceId,
        },
      })
    }
    const lock = {
      userId,
      workspaceId,
      runId,
      deviceId,
      acquiredAt: existing?.runId === runId ? existing.acquiredAt : new Date().toISOString(),
      expiresAt: now + ttlMs,
    }
    this.locks.set(key, lock)
    return lock
  }

  release(userId, workspaceId, runId = null) {
    const key = this._key(userId, workspaceId)
    const existing = this.locks.get(key)
    if (!existing) return false
    if (runId && existing.runId !== runId) return false
    this.locks.delete(key)
    return true
  }

  releaseByRun(userId, runId) {
    let released = 0
    for (const [key, lock] of this.locks) {
      if (lock.userId === userId && lock.runId === runId) {
        this.locks.delete(key)
        released += 1
      }
    }
    return released
  }

  sweep(now = Date.now()) {
    for (const [key, lock] of this.locks) {
      if (lock.expiresAt <= now) this.locks.delete(key)
    }
  }

  list(userId = null) {
    this.sweep()
    return [...this.locks.values()].filter((lock) => !userId || lock.userId === userId)
  }
}

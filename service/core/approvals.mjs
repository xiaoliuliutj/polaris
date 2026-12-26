/**
 * 工具审批（持久化 + 进程内等待）
 *
 * 流程：
 *   1. 高风险工具执行前 create() → 落盘 pending → 返回 approval + 等待 Promise
 *   2. 客户端审批 → decide() 落盘决策并解决 Promise
 *   3. 超时/拒绝 → 工具不执行
 *
 * 持久化：data/users/<uid>/approvals.json { version: 1, items: [...] }（按 approvalId upsert，保留最近 500 条）
 * 审批一次记忆：同意过的工具记入 data/users/<uid>/approved-tools.json，同一用户后续调用同工具免审批
 * 重启恢复：recoverOnBoot() 把遗留 pending 标 expired（resolution=SERVICE_RESTART）；
 *           原 Run 由 runStore.scanInterrupted 标 interrupted；启动时给会话留一条提示消息并投递。
 */
import fs from 'node:fs'
import path from 'node:path'
import { newId } from '../../packages/shared/ids.mjs'
import { readJson, writeJson } from './json-store.mjs'
import { userDir, ensureUserDirs, usersDir } from './paths.mjs'

const MAX_RECORDS = 500

export class ApprovalManager {
  constructor({ timeoutMs = 300000, dataDir = null } = {}) {
    this.timeoutMs = timeoutMs
    this.dataDir = dataDir
    this.items = new Map() // approvalId -> { record, resolve, timer }
  }

  _file(userId) {
    ensureUserDirs(this.dataDir, userId)
    return path.join(userDir(this.dataDir, userId), 'approvals.json')
  }

  _read(userId) {
    const data = readJson(this._file(userId), { version: 1, items: [] })
    return Array.isArray(data.items) ? data : { version: 1, items: [] }
  }

  _persist(userId, record) {
    if (!this.dataDir) return record
    const data = this._read(userId)
    const copy = { ...record }
    const idx = data.items.findIndex((row) => row.approvalId === copy.approvalId)
    if (idx >= 0) data.items[idx] = copy
    else data.items.push(copy)
    if (data.items.length > MAX_RECORDS) data.items = data.items.slice(-MAX_RECORDS)
    writeJson(this._file(userId), data)
    return record
  }

  create({ userId, runId, tool, args, reason = '' }) {
    const approvalId = newId('apr')
    const record = {
      approvalId,
      userId,
      runId,
      tool,
      args: args || {},
      reason,
      status: 'pending',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + this.timeoutMs).toISOString(),
    }
    // 先落盘再等待：重启后仍能查到这条未决审批（由 recoverOnBoot 标 expired）
    this._persist(userId, record)
    let resolveFn
    const wait = new Promise((resolve) => { resolveFn = resolve })
    const timer = setTimeout(() => {
      const item = this.items.get(approvalId)
      if (!item) return
      item.record.status = 'expired'
      item.record.decidedAt = new Date().toISOString()
      item.record.resolution = 'TIMEOUT'
      this._persist(item.record.userId, item.record)
      this.items.delete(approvalId)
      resolveFn({ approved: false, reason: 'TIMEOUT' })
    }, this.timeoutMs)
    timer.unref?.()
    this.items.set(approvalId, { record, resolve: resolveFn, timer })
    return { approval: record, wait }
  }

  decide(userId, approvalId, approve) {
    const item = this.items.get(approvalId)
    if (!item || item.record.userId !== userId) return null
    clearTimeout(item.timer)
    this.items.delete(approvalId)
    item.record.status = approve ? 'approved' : 'denied'
    item.record.decidedAt = new Date().toISOString()
    item.record.resolution = approve ? 'APPROVED' : 'DENIED'
    this._persist(userId, item.record)
    if (approve) this.approveTool(userId, item.record.tool, { approvalId, runId: item.record.runId })
    item.resolve({ approved: !!approve, reason: approve ? 'APPROVED' : 'DENIED' })
    return item.record
  }

  /* ---------------- 工具级「审批一次」记忆 ---------------- */

  _toolsFile(userId) {
    ensureUserDirs(this.dataDir, userId)
    return path.join(userDir(this.dataDir, userId), 'approved-tools.json')
  }

  _readTools(userId) {
    if (!this.dataDir) return { version: 1, tools: {} }
    const data = readJson(this._toolsFile(userId), { version: 1, tools: {} })
    return data && typeof data.tools === 'object' && data.tools ? data : { version: 1, tools: {} }
  }

  isToolApproved(userId, tool) {
    if (!tool) return false
    return !!this._readTools(userId).tools[tool]
  }

  approveTool(userId, tool, meta = {}) {
    if (!tool) return null
    const data = this._readTools(userId)
    const entry = {
      tool,
      approvedAt: new Date().toISOString(),
      approvalId: meta.approvalId || null,
      runId: meta.runId || null,
    }
    data.tools[tool] = entry
    if (this.dataDir) writeJson(this._toolsFile(userId), data)
    return entry
  }

  revokeTool(userId, tool) {
    const data = this._readTools(userId)
    if (!tool || !data.tools[tool]) return false
    delete data.tools[tool]
    if (this.dataDir) writeJson(this._toolsFile(userId), data)
    return true
  }

  listApprovedTools(userId) {
    return Object.values(this._readTools(userId).tools)
      .sort((a, b) => String(b.approvedAt || '').localeCompare(String(a.approvedAt || '')))
  }

  /** 待审批（内存中等待决策的项，供 UI 显示操作按钮） */
  list(userId) {
    return [...this.items.values()]
      .filter((item) => item.record.userId === userId)
      .map((item) => item.record)
  }

  /** 最近审批记录（含已结束的，供历史查看；新的在前） */
  recent(userId, limit = 20) {
    if (!this.dataDir) return []
    const data = this._read(userId)
    return [...data.items]
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, limit)
  }

  get(userId, approvalId) {
    const item = this.items.get(approvalId)
    if (item && item.record.userId === userId) return item.record
    if (!this.dataDir) return null
    return this._read(userId).items.find((row) => row.approvalId === approvalId) || null
  }

  /**
   * 启动时恢复：把落盘里仍为 pending 的审批标 expired（服务重启后等待者已不存在）。
   * 返回被置为失效的记录列表，调用方负责发提示消息/投递。
   */
  recoverOnBoot({ reason = 'SERVICE_RESTART' } = {}) {
    if (!this.dataDir) return []
    const root = usersDir(this.dataDir)
    if (!fs.existsSync(root)) return []
    const expired = []
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const userId = entry.name
      const data = this._read(userId)
      let changed = false
      for (const rec of data.items) {
        if (rec.status !== 'pending') continue
        rec.status = 'expired'
        rec.decidedAt = new Date().toISOString()
        rec.resolution = reason
        expired.push(rec)
        changed = true
      }
      if (changed) writeJson(this._file(userId), data)
    }
    return expired
  }
}

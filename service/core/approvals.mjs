/**
 * 工具审批（内存态）
 *
 * 流程：
 *   1. 高风险工具执行前 create() → 返回 approval + 等待 Promise
 *   2. 客户端审批 → decide() 解决 Promise
 *   3. 超时/拒绝 → 工具不执行
 *
 * 当前为单进程内存态；服务重启后未决审批丢失（Run 会标中断）。
 */
import { newId } from '../../packages/shared/ids.mjs'

export class ApprovalManager {
  constructor({ timeoutMs = 300000 } = {}) {
    this.timeoutMs = timeoutMs
    this.items = new Map() // approvalId -> { record, resolve, timer }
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
    let resolveFn
    const wait = new Promise((resolve) => { resolveFn = resolve })
    const timer = setTimeout(() => {
      const item = this.items.get(approvalId)
      if (!item) return
      item.record.status = 'expired'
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
    item.resolve({ approved: !!approve, reason: approve ? 'APPROVED' : 'DENIED' })
    return item.record
  }

  list(userId) {
    return [...this.items.values()]
      .filter((item) => item.record.userId === userId)
      .map((item) => item.record)
  }

  get(userId, approvalId) {
    const item = this.items.get(approvalId)
    return item && item.record.userId === userId ? item.record : null
  }
}

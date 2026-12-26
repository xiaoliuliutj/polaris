/**
 * 会话上下文快照（对齐 Jarvis App 上下文彩条 + 压缩上下文）
 *
 * 持久化：data/users/<uid>/app/context.json
 * 形状：{ sessionId, totalTokens, maxTokens, rawMaxTokens, percentage, estimated, pendingCompact,
 *         categories: [{ id, name, tokens, kind }], updatedAt }
 * categories.id 与 App 前端分组对应：system_prompt / messages / mcp_tools / memory_files / free_space
 */
import path from 'node:path'
import { appDir, ensureUserDirs } from './paths.mjs'
import { readJson, writeJson } from './json-store.mjs'

export const DEFAULT_CONTEXT_WINDOW = 200000

function nowIso() {
  return new Date().toISOString()
}

/** 配置的上下文窗口（必须是 100000–1000000 的整数）；都没有配置返回 0 */
export function configuredContextWindow(...candidates) {
  for (const value of candidates) {
    const n = Math.round(Number(value) || 0)
    if (n >= 100000 && n <= 1000000) return n
  }
  return 0
}

/** 有效上下文窗口：配置优先，其次传入的模型窗口，最后默认窗口 */
export function resolveContextWindow(...candidates) {
  return configuredContextWindow(...candidates) || DEFAULT_CONTEXT_WINDOW
}

/**
 * 按字符数估算上下文分类（中文约 3 字符 ≈ 1 token；工具 schema 偏英文按 4 字符 ≈ 1 token）。
 * totalTokens 已知（模型真实 usage）时直接用它约束各项；未知时按分类求和。
 */
export function estimateContextUsage({
  totalTokens = 0,
  systemChars = 0,
  memoryChars = 0,
  toolChars = 0,
  messageChars = 0,
  maxTokens = DEFAULT_CONTEXT_WINDOW,
} = {}) {
  const memoryCharsSafe = Math.max(0, Number(memoryChars) || 0)
  const systemCharsSafe = Math.max(0, Number(systemChars) || 0)
  let systemTokens = Math.round(Math.max(0, systemCharsSafe - memoryCharsSafe) / 3)
  let memoryTokens = Math.round(memoryCharsSafe / 3)
  let toolTokens = Math.round(Math.max(0, Number(toolChars) || 0) / 4)
  let total = Number(totalTokens) || 0
  const estimated = !total
  if (!total) {
    total = systemTokens + memoryTokens + toolTokens + Math.round(Math.max(0, Number(messageChars) || 0) / 3)
  }
  const overhead = systemTokens + memoryTokens + toolTokens
  if (overhead > total && overhead > 0) {
    const scale = total / overhead
    systemTokens = Math.round(systemTokens * scale)
    memoryTokens = Math.round(memoryTokens * scale)
    toolTokens = Math.round(toolTokens * scale)
  }
  const messageTokens = Math.max(0, total - systemTokens - memoryTokens - toolTokens)
  const window = resolveContextWindow(maxTokens)
  const categories = [
    { id: 'system_prompt', name: 'System prompt', tokens: systemTokens, kind: 'used' },
    { id: 'messages', name: 'Messages', tokens: messageTokens, kind: 'used' },
    { id: 'mcp_tools', name: 'MCP tools', tokens: toolTokens, kind: 'used' },
    { id: 'memory_files', name: 'Memory files', tokens: memoryTokens, kind: 'used' },
    { id: 'free_space', name: 'Free space', tokens: Math.max(0, window - total), kind: 'free' },
  ]
  return {
    totalTokens: total,
    maxTokens: window,
    rawMaxTokens: window,
    percentage: window ? total / window * 100 : 0,
    estimated,
    categories,
  }
}

export class ContextStore {
  constructor(dataDir) {
    this.dataDir = dataDir
  }

  _file(userId) {
    return path.join(appDir(this.dataDir, userId), 'context.json')
  }

  read(userId, sessionId = '') {
    const data = readJson(this._file(userId), null)
    if (!data || !Array.isArray(data.categories)) return null
    if (sessionId && data.sessionId && data.sessionId !== sessionId) return null
    return data
  }

  write(userId, sessionId, context) {
    if (!context) return null
    ensureUserDirs(this.dataDir, userId)
    const entry = {
      sessionId: sessionId || '',
      totalTokens: Number(context.totalTokens) || 0,
      maxTokens: Number(context.maxTokens) || 0,
      rawMaxTokens: Number(context.rawMaxTokens) || Number(context.maxTokens) || 0,
      percentage: Number(context.percentage) || 0,
      estimated: !!context.estimated,
      pendingCompact: !!context.pendingCompact,
      categories: (Array.isArray(context.categories) ? context.categories : []).map((item) => ({
        id: item?.id || '',
        name: item?.name || '',
        tokens: Number(item?.tokens) || 0,
        kind: item?.kind || 'used',
      })),
      updatedAt: nowIso(),
    }
    writeJson(this._file(userId), entry)
    return entry
  }

  /** 手动压缩完成：消息分类换成压缩摘要的预估占用并标 pendingCompact，下一轮真实 usage 写入时自然覆盖 */
  markCompacted(userId, sessionId, { handoffChars = 0 } = {}) {
    const previous = this.read(userId, sessionId)
    if (!previous || !Array.isArray(previous.categories) || !previous.categories.length) return null
    const handoffTokens = Math.max(80, Math.round((Number(handoffChars) || 0) / 2.5))
    const categories = previous.categories.map((item) => (
      item && (item.id === 'messages' || item.name === 'Messages')
        ? { ...item, tokens: handoffTokens }
        : { ...item }
    ))
    const totalTokens = categories
      .filter((item) => item && item.kind !== 'free' && item.kind !== 'deferred')
      .reduce((sum, item) => sum + (Number(item.tokens) || 0), 0)
    const maxTokens = Number(previous.maxTokens) || Number(previous.rawMaxTokens) || 0
    for (const item of categories) {
      if (item && (item.id === 'free_space' || item.kind === 'free')) {
        item.tokens = Math.max(0, maxTokens - totalTokens)
      }
    }
    return this.write(userId, sessionId, {
      ...previous,
      categories,
      totalTokens,
      maxTokens,
      rawMaxTokens: previous.rawMaxTokens || maxTokens,
      percentage: maxTokens ? totalTokens / maxTokens * 100 : 0,
      estimated: true,
      pendingCompact: true,
    })
  }
}

/**
 * local-mcp provider：用户工具（data/tools/<owner>/<name>/index.mjs）。
 *
 * 每次调用起一个 stdio MCP 子进程，调用完即关闭；子进程环境剔除父进程敏感变量，
 * 只注入 POLARIS_USER_ID / POLARIS_PRINCIPAL_ID / POLARIS_ROLE / POLARIS_DATA_DIR /
 * POLARIS_USER_DIR / POLARIS_TOOL_OWNER_ID 与该用户的工具配置 POLARIS_TOOL_CONFIG。
 */
import fs from 'node:fs'
import path from 'node:path'
import { buildStdioTarget, callMcpTool, discoverMcpTools, selectMcpTool, toolChildEnv } from '../mcp-client.mjs'

export const type = 'local-mcp'

function targetFor(def, ctx) {
  const entry = def.impl?.path
  if (!entry || !fs.existsSync(entry)) throw new Error(`用户工具文件不存在：${entry || def.id}`)
  const userId = ctx.userId || ''
  const extra = {
    POLARIS_USER_ID: userId,
    POLARIS_PRINCIPAL_ID: userId,
    POLARIS_ROLE: ctx.role || 'user',
    POLARIS_DATA_DIR: ctx.dataDir || '',
    POLARIS_USER_DIR: ctx.dataDir && userId ? path.join(ctx.dataDir, 'users', userId) : '',
    POLARIS_TOOL_OWNER_ID: def.ownerId || '',
  }
  const toolConfig = ctx.toolConfig && Object.keys(ctx.toolConfig).length ? JSON.stringify(ctx.toolConfig) : ''
  if (toolConfig) extra.POLARIS_TOOL_CONFIG = toolConfig
  return buildStdioTarget({
    command: process.execPath,
    args: [entry],
    env: toolChildEnv(extra),
  })
}

export async function execute(def, args, ctx = {}) {
  const target = targetFor(def, ctx)
  return callMcpTool(target, def.impl?.tool || def.id, args || {}, {
    timeoutMs: Number(ctx.timeoutMs) || 120000,
  })
}

export async function discover(def, ctx = {}) {
  const target = targetFor(def, ctx)
  const tools = await discoverMcpTools(target, { timeoutMs: Number(ctx.timeoutMs) || 20000 })
  const chosen = selectMcpTool(tools, { id: def.id, tool: def.impl?.tool })
  return {
    tool: chosen.name,
    description: chosen.description || '',
    inputSchema: chosen.inputSchema || null,
  }
}

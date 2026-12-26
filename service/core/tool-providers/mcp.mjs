/**
 * mcp provider：外接 MCP server（stdio 命令或 Streamable HTTP 地址）。
 *
 * impl:
 *   - stdio: { command, args?, env?, cwd?, tool? }
 *   - http : { url, headers?, tool? }
 * env 值支持 {{config.xxx}} 占位符，从外接工具定义里的 config 取（密钥只存在服务端 0600 文件）。
 */
import { buildHttpTarget, buildStdioTarget, callMcpTool, discoverMcpTools, selectMcpTool, toolChildEnv } from '../mcp-client.mjs'
import { resolveTemplateValue } from '../tool-template.mjs'

export const type = 'mcp'

function targetFor(def, ctx = {}) {
  const impl = def.impl || {}
  const config = def.config && typeof def.config === 'object' ? def.config : {}
  if (impl.url) {
    const url = resolveTemplateValue(impl.url, { config })
    const headers = resolveTemplateValue(impl.headers || {}, { config })
    return buildHttpTarget({ url, headers })
  }
  if (!impl.command) throw new Error('MCP 外接工具缺少 impl.command 或 impl.url')
  const env = resolveTemplateValue(impl.env || {}, { config })
  return buildStdioTarget({
    command: impl.command,
    args: impl.args || [],
    cwd: impl.cwd,
    env: toolChildEnv({
      ...env,
      POLARIS_USER_ID: ctx.userId || '',
      POLARIS_PRINCIPAL_ID: ctx.userId || '',
      POLARIS_ROLE: ctx.role || 'user',
    }),
  })
}

export async function execute(def, args, ctx = {}) {
  const target = targetFor(def, ctx)
  return callMcpTool(target, def.impl?.tool || def.id, args || {}, {
    timeoutMs: Number(ctx.timeoutMs) || 120000,
  })
}

export async function discover(def, ctx = {}) {
  const target = targetFor(def)
  const tools = await discoverMcpTools(target, { timeoutMs: Number(ctx.timeoutMs) || 20000 })
  const chosen = selectMcpTool(tools, { id: def.id, tool: def.impl?.tool })
  return {
    tool: chosen.name,
    description: chosen.description || '',
    inputSchema: chosen.inputSchema || null,
  }
}

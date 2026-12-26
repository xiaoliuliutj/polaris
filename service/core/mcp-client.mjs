/**
 * MCP 客户端：把本地 stdio / Streamable HTTP MCP server 接进北极星工具执行层。
 *
 * 用户工具（data/tools/<owner>/<name>/index.mjs）与外接 mcp 工具都走这里：
 *   - discoverMcpTools(target)  —— 创建/更新时拉取工具清单（拿到 inputSchema 给模型看）
 *   - callMcpTool(target, ...)  —— 执行时按名字调用并归一化结果
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { sanitizedEnv } from './local-exec.mjs'

export const DEFAULT_MCP_TIMEOUT_MS = 60000
const CLOSE_TIMEOUT_MS = 2000

function cleanEnv(extra) {
  const out = {}
  for (const [key, value] of Object.entries(extra || {})) {
    if (value === undefined || value === null || value === '') continue
    out[String(key)] = String(value)
  }
  return out
}

/** 子进程环境：父进程敏感变量全部剔除，只留基础环境 + 显式传入的变量。 */
export function toolChildEnv(extra = {}) {
  return { ...sanitizedEnv(process.env), ...cleanEnv(extra) }
}

export function buildStdioTarget({ command, args = [], cwd, env = {} } = {}) {
  if (!command) throw new Error('缺少 MCP 启动命令（command）')
  return {
    kind: 'stdio',
    command: String(command),
    args: Array.isArray(args) ? args.map(String) : [],
    cwd: cwd ? String(cwd) : undefined,
    env: cleanEnv(env),
  }
}

export function buildHttpTarget({ url, headers = {} } = {}) {
  let parsed
  try { parsed = new URL(String(url || '')) } catch { throw new Error(`MCP 服务地址不合法：${url || '（空）'}`) }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('MCP 服务地址必须是 http/https')
  return { kind: 'http', url: parsed.toString(), headers: cleanEnv(headers) }
}

function withTimeout(promise, ms, label) {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}（${ms}ms）`)), ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function createTransport(target) {
  if (target.kind === 'http') {
    return new StreamableHTTPClientTransport(new URL(target.url), target.headers && Object.keys(target.headers).length
      ? { requestInit: { headers: target.headers } }
      : undefined)
  }
  return new StdioClientTransport({
    command: target.command,
    args: target.args || [],
    cwd: target.cwd,
    env: target.env || {},
    stderr: 'ignore',
  })
}

async function withMcpClient(target, fn, { timeoutMs = DEFAULT_MCP_TIMEOUT_MS } = {}) {
  if (!target) throw new Error('缺少 MCP 目标配置')
  const client = new Client({ name: 'polaris', version: '1.0.0' }, { capabilities: {} })
  let transport = null
  let connected = false
  try {
    transport = createTransport(target)
    await withTimeout(client.connect(transport, { timeout: timeoutMs }), timeoutMs, 'MCP 连接超时')
    connected = true
    return await fn(client)
  } finally {
    try {
      if (connected) await withTimeout(client.close(), CLOSE_TIMEOUT_MS, 'MCP 关闭超时')
      else if (transport?.close) await withTimeout(transport.close(), CLOSE_TIMEOUT_MS, 'MCP 关闭超时')
    } catch {}
  }
}

function normalizeMcpResult(result) {
  const textParts = []
  for (const item of (result?.content || [])) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'text' && typeof item.text === 'string') textParts.push(item.text)
    else if (item.type === 'image') textParts.push(`[image ${item.mimeType || 'image'}]`)
    else if (item.type === 'audio') textParts.push(`[audio ${item.mimeType || 'audio'}]`)
    else if (item.type === 'resource' && item.resource?.text) textParts.push(String(item.resource.text))
    else if (item.type === 'resource_link') textParts.push(String(item.uri || item.name || '[resource]'))
  }
  const text = textParts.join('\n').trim()
  if (result?.isError) throw new Error(text || 'MCP 工具返回错误')
  if (result?.structuredContent !== undefined && result.structuredContent !== null && !text) {
    return result.structuredContent
  }
  if (text) return text
  if (result?.structuredContent !== undefined && result.structuredContent !== null) return result.structuredContent
  return result ?? null
}

/** 拉取 MCP server 的工具清单（name / description / inputSchema）。 */
export async function discoverMcpTools(target, { timeoutMs = DEFAULT_MCP_TIMEOUT_MS } = {}) {
  const result = await withMcpClient(
    target,
    (client) => client.listTools(undefined, { timeout: timeoutMs }),
    { timeoutMs },
  )
  return Array.isArray(result?.tools) ? result.tools : []
}

/** 按工具名调用 MCP 工具，返回文本或 structuredContent。 */
export async function callMcpTool(target, toolName, args = {}, { timeoutMs = DEFAULT_MCP_TIMEOUT_MS } = {}) {
  const result = await withMcpClient(
    target,
    (client) => client.callTool({ name: toolName, arguments: args || {} }, undefined, { timeout: timeoutMs }),
    { timeoutMs },
  )
  return normalizeMcpResult(result)
}

/**
 * 一个 MCP server 只对应一个逻辑工具时（北极星用户工具/外接工具的契约）：
 * 优先 impl.tool 指定名 → 与 id 同名的 tool → 唯一 tool；多个且没指定就报错。
 */
export function selectMcpTool(tools, { id, tool } = {}) {
  const list = Array.isArray(tools) ? tools : []
  if (!list.length) throw new Error('MCP server 没有注册任何工具')
  if (tool) {
    const found = list.find((item) => item.name === tool)
    if (!found) throw new Error(`MCP server 里没有工具 "${tool}"（可用：${list.map((t) => t.name).join(', ')}）`)
    return found
  }
  const sameName = list.find((item) => item.name === id)
  if (sameName) return sameName
  if (list.length === 1) return list[0]
  throw new Error(`MCP server 提供了多个工具（${list.map((t) => t.name).join(', ')}），请在 impl.tool 指定要映射的工具`)
}

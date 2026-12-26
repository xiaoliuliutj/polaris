/**
 * 用户工具（data/tools/<ownerId>/<name>/{manifest.json,index.mjs}）
 *
 * 规则（对齐 Jarvis 基线 §3.4）：
 *   - 所有用户都可以创建工具；创建后所有用户都能使用
 *   - 只有创建者（或 owner/main）可以修改/删除自己的工具
 *   - access=owner 的工具仅主人/主会话可见可用
 *   - 工具名全局唯一，不能与系统工具 / 外接工具冲突
 *   - 代码必须是完整的 stdio MCP server（以 server.connect(new StdioServerTransport()) 结尾）
 *
 * 创建/更新后会尝试用 MCP 客户端连一下，把 inputSchema 存进 manifest 供模型调用使用。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { userToolsDir, userToolDir } from './paths.mjs'
import {
  TOOL_NAME_RE,
  normalizeToolSummary,
  normalizeConfigFields,
  normalizeInputSchema,
} from './tool-definition.mjs'
import { listExternalToolDefinitions } from './external-tools.mjs'
import * as localMcp from './tool-providers/local-mcp.mjs'

const PROTECTED_NAMES = new Set(['_meta', 'android_native'])
const FALLBACK_SCHEMA = normalizeInputSchema(null)

export function listUserToolManifests(dataDir) {
  if (!dataDir) return []
  const root = userToolsDir(dataDir)
  if (!fs.existsSync(root)) return []
  const result = []
  for (const ownerId of fs.readdirSync(root)) {
    const ownerDir = path.join(root, ownerId)
    let isDir = false
    try { isDir = fs.statSync(ownerDir).isDirectory() } catch {}
    if (!isDir) continue
    for (const name of fs.readdirSync(ownerDir)) {
      const dir = path.join(ownerDir, name)
      const manifestFile = path.join(dir, 'manifest.json')
      const indexFile = path.join(dir, 'index.mjs')
      if (!fs.existsSync(manifestFile) || !fs.existsSync(indexFile)) continue
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
        if (!manifest || manifest.name !== name) continue
        result.push({ ...manifest, ownerId: manifest.ownerId || ownerId, dir, indexFile })
      } catch {}
    }
  }
  return result.sort((a, b) => String(a.name).localeCompare(String(b.name)))
}

export function findUserTool(dataDir, name) {
  return listUserToolManifests(dataDir).find((tool) => tool.name === name) || null
}

function assertNameAvailable(dataDir, name, { reservedNames = [] } = {}) {
  if (!TOOL_NAME_RE.test(name)) throw new Error('工具名只能是小写字母/数字/下划线，且以字母开头')
  if (PROTECTED_NAMES.has(name)) throw new Error(`"${name}" 是保留名称`)
  if (reservedNames.includes(name)) throw new Error(`系统工具 "${name}" 已存在，请换一个名字`)
  if (findUserTool(dataDir, name)) throw new Error(`工具 "${name}" 已存在，且工具名必须全局唯一`)
  if (listExternalToolDefinitions(dataDir).some((tool) => tool.id === name)) {
    throw new Error(`外接工具 "${name}" 已存在，工具 id 必须全局唯一`)
  }
}

function checkSyntax(file) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe', timeout: 10000 })
  } catch (err) {
    const detail = [err.stderr?.toString?.(), err.stdout?.toString?.(), err.message].filter(Boolean).join('\n').trim()
    throw new Error(`语法错误：${detail.slice(0, 800)}`)
  }
}

function bumpVersion(version = '1.0.0') {
  const parts = String(version || '1.0.0').split('.').map((n) => Number(n) || 0)
  parts[2] = (parts[2] || 0) + 1
  return parts.join('.')
}

function assertCanManage(ownerId, role, tool) {
  if (role === 'owner' || role === 'maintainer') return
  if (tool.ownerId !== ownerId) throw new Error(`工具 "${tool.name}" 属于其他用户，不能修改或删除`)
}

async function discoverUserTool(dataDir, manifest) {
  const def = {
    id: manifest.name,
    ownerId: manifest.ownerId,
    impl: { type: 'local-mcp', path: manifest.indexFile, tool: manifest.mcpTool || '' },
  }
  const found = await localMcp.discover(def, { dataDir, userId: manifest.ownerId, role: 'owner' })
  return {
    tool: found.tool || manifest.name,
    inputSchema: normalizeInputSchema(found.inputSchema),
  }
}

function writeManifest(tool, manifest) {
  fs.writeFileSync(path.join(tool.dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
}

export async function createUserTool(dataDir, {
  ownerId,
  name,
  description,
  summary,
  code,
  access = 'all',
  configFields = [],
} = {}, options = {}) {
  if (!ownerId) throw new Error('缺少创建者')
  const toolName = String(name || '').trim()
  assertNameAvailable(dataDir, toolName, options)
  const desc = String(description || '').trim()
  if (!desc) throw new Error('description 必填（给模型看的能力说明）')
  const short = normalizeToolSummary(summary)
  if (!short) throw new Error('summary 必填（给用户看的一句话简介）')
  if (typeof code !== 'string' || code.trim().length < 30) {
    throw new Error('code 不完整：需要完整的 MCP server 代码')
  }

  const dir = userToolDir(dataDir, ownerId, toolName)
  fs.mkdirSync(dir, { recursive: true })
  const indexFile = path.join(dir, 'index.mjs')
  fs.writeFileSync(indexFile, code, 'utf8')
  try {
    checkSyntax(indexFile)
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true })
    throw err
  }

  const manifest = {
    name: toolName,
    description: desc,
    summary: short,
    ownerId,
    createdAt: new Date().toISOString(),
    version: '1.0.0',
    enabled: true,
    access: access === 'owner' ? 'owner' : 'all',
    configFields: normalizeConfigFields(configFields),
    mcpTool: toolName,
    inputSchema: FALLBACK_SCHEMA,
  }
  let warning = ''
  try {
    const found = await discoverUserTool(dataDir, { ...manifest, indexFile })
    manifest.mcpTool = found.tool
    manifest.inputSchema = found.inputSchema
  } catch (err) {
    warning = `未能从工具代码读取 schema（${err.message}）；模型暂时看不到参数，修好后用 update_tool 刷新`
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  return { manifest: { ...manifest, ownerId, dir, indexFile }, dir, indexFile, warning }
}

export async function updateUserTool(dataDir, {
  ownerId,
  role,
  name,
  code,
  description,
  summary,
  access,
  configFields,
} = {}) {
  const tool = findUserTool(dataDir, String(name || ''))
  if (!tool) throw new Error(`用户工具 "${name}" 不存在；系统工具请直接修改项目文件`)
  assertCanManage(ownerId, role, tool)
  const hasCode = code !== undefined && code !== null && String(code).trim() !== ''
  if (hasCode && (typeof code !== 'string' || code.trim().length < 30)) {
    throw new Error('code 不完整：需要完整的 MCP server 代码')
  }

  if (hasCode) {
    // node --check 需要 .mjs 扩展名；临时文件不能叫 .tmp
    const tmpFile = path.join(tool.dir, 'index.tmp.mjs')
    fs.writeFileSync(tmpFile, code, 'utf8')
    try {
      checkSyntax(tmpFile)
    } catch (err) {
      fs.unlinkSync(tmpFile)
      throw err
    }
    fs.copyFileSync(tmpFile, tool.indexFile)
    fs.unlinkSync(tmpFile)
  }

  const manifest = {
    ...tool,
    description: description !== undefined && String(description).trim() ? String(description).trim() : tool.description,
    summary: summary !== undefined ? (normalizeToolSummary(summary) || tool.summary) : tool.summary,
    access: access === 'owner' || access === 'all' ? access : (tool.access === 'owner' ? 'owner' : 'all'),
    configFields: configFields !== undefined ? normalizeConfigFields(configFields) : normalizeConfigFields(tool.configFields),
    version: bumpVersion(tool.version),
    updatedAt: new Date().toISOString(),
  }
  delete manifest.dir
  delete manifest.indexFile

  let warning = ''
  if (hasCode) {
    try {
      const found = await discoverUserTool(dataDir, { ...manifest, indexFile: tool.indexFile })
      manifest.mcpTool = found.tool
      manifest.inputSchema = found.inputSchema
    } catch (err) {
      warning = `未能从工具代码读取 schema（${err.message}）；暂时沿用上一版参数定义`
    }
  }
  writeManifest(tool, manifest)
  return { manifest: { ...manifest, ownerId: tool.ownerId, dir: tool.dir, indexFile: tool.indexFile }, warning }
}

export function deleteUserTool(dataDir, { ownerId, role, name } = {}) {
  const tool = findUserTool(dataDir, String(name || ''))
  if (!tool) throw new Error(`用户工具 "${name}" 不存在；系统工具不能用 _meta 删除`)
  assertCanManage(ownerId, role, tool)
  fs.rmSync(tool.dir, { recursive: true, force: true })
  return tool
}

export function toggleUserTool(dataDir, { ownerId, role, name, enabled } = {}) {
  const tool = findUserTool(dataDir, String(name || ''))
  if (!tool) throw new Error(`用户工具 "${name}" 不存在；系统工具不能用 _meta 禁用`)
  assertCanManage(ownerId, role, tool)
  const manifest = { ...tool, enabled: !!enabled }
  delete manifest.dir
  delete manifest.indexFile
  writeManifest(tool, manifest)
  return manifest
}

/** 补齐没有 inputSchema 的用户工具（如旧数据）：启动时后台刷新，不阻塞主流程。 */
export async function refreshUserToolSchemas(dataDir) {
  const updated = []
  for (const tool of listUserToolManifests(dataDir)) {
    if (tool.inputSchema && tool.inputSchema.properties && Object.keys(tool.inputSchema.properties).length) continue
    try {
      const found = await discoverUserTool(dataDir, tool)
      const manifest = { ...tool, mcpTool: found.tool, inputSchema: found.inputSchema }
      delete manifest.dir
      delete manifest.indexFile
      writeManifest(tool, manifest)
      updated.push(tool.name)
    } catch {}
  }
  return updated
}

/** 用户工具的统一工具定义（catalog 用）。 */
export function userToolToDefinition(manifest) {
  return {
    id: manifest.name,
    name: manifest.name,
    summary: manifest.summary || '',
    description: manifest.description || '',
    class: 'jarvis',
    provider: 'local-mcp',
    access: manifest.access === 'owner' ? 'owner' : 'all',
    risk: manifest.risk || '',
    icon: manifest.icon || '',
    category: manifest.category || '',
    tags: manifest.tags || [],
    configFields: manifest.configFields || [],
    inputSchema: normalizeInputSchema(manifest.inputSchema),
    available: true,
    enabledByDefault: true,
    enabled: manifest.enabled !== false,
    ownerId: manifest.ownerId || null,
    source: 'user',
    scope: 'user',
    version: manifest.version || '',
    createdAt: manifest.createdAt || null,
    updatedAt: manifest.updatedAt || null,
    impl: { type: 'local-mcp', path: manifest.indexFile, tool: manifest.mcpTool || manifest.name },
  }
}

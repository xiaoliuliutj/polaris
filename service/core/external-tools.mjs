/**
 * 外接工具注册表（全局）。
 *
 * - 定义是全局的：owner / maintainer 可以增删改，普通用户只读，只能在设置里启用/停用。
 * - 启用状态是每用户的：data/users/<uid>/app/tools.json（tool-settings.mjs）。
 * - 定义文件 data/external-tools.json 只存覆盖/新增（0600，可能含密钥）；内置定义在代码里。
 * - 视频/语音/图像等模型能力不放这里，它们走 config.multimodal / config.speech。
 *
 * provider：
 *   - android-native：内置安卓原生工具 → 设备通道（定位/短信/闹钟/通知）
 *   - mcp：外接 MCP server（stdio 命令或 Streamable HTTP）
 *   - http：外接 REST API（url/method/headers/query/body + {{config.x}} 占位符）
 */
import fs from 'node:fs'
import { externalToolsFile } from './paths.mjs'
import { readJson, writeJson } from './json-store.mjs'
import {
  EXTERNAL_PROVIDERS,
  TOOL_NAME_RE,
  TOOL_PROVIDER,
  normalizeExternalTool,
  normalizeToolSummary,
  normalizeConfigFields,
  normalizeTags,
  normalizeInputSchema,
  isOwnerOrMaintainer,
} from './tool-definition.mjs'
import * as mcpProvider from './tool-providers/mcp.mjs'
import { resolveTemplateValue } from './tool-template.mjs'

const MANAGE_ERROR = '只有主人或主会话可以管理外接工具'
const ALLOWED_PROVIDERS = new Set(EXTERNAL_PROVIDERS)

// 真正接了执行层的 Android 原生工具；其余保持 available:false。
const IMPLEMENTED_ANDROID_TOOLS = new Set([
  'android_location',
  'android_alarm',
  'android_sms',
  'android_notification',
  'android_app_status',
])

export const BUILTIN_EXTERNAL_TOOLS = Object.freeze([
  {
    id: 'android_location',
    name: '手机定位',
    summary: '获取手机当前位置',
    description: '读取当前连接的 Android 手机定位（系统缓存或实时刷新，最多约 8 秒），返回经纬度、精度和定位来源。需要手机在线且已授予定位权限。',
    provider: TOOL_PROVIDER.ANDROID_NATIVE,
    icon: '📍',
    category: '手机',
    risk: 'high',
    tags: ['android', 'location', '定位'],
    available: true,
    enabledByDefault: true,
    inputSchema: {
      type: 'object',
      properties: {
        fresh: { type: 'boolean', description: '是否尝试实时刷新（最多约 8 秒），默认 false 只读系统缓存' },
      },
      additionalProperties: true,
    },
    impl: { type: TOOL_PROVIDER.ANDROID_NATIVE, deviceTool: 'android.location' },
    configFields: [],
  },
  {
    id: 'android_alarm',
    name: '手机闹钟',
    summary: '设置手机系统闹钟',
    description: '在 Android 手机上创建系统闹钟。传 24 小时制 hour / minute，可选 label（备注）、vibrate（是否震动）。需要手机在线。',
    provider: TOOL_PROVIDER.ANDROID_NATIVE,
    icon: '⏰',
    category: '手机',
    risk: 'medium',
    tags: ['android', 'alarm', '闹钟'],
    available: true,
    enabledByDefault: true,
    inputSchema: {
      type: 'object',
      properties: {
        hour: { type: 'integer', description: '小时（0-23）' },
        minute: { type: 'integer', description: '分钟（0-59）' },
        label: { type: 'string', description: '闹钟备注，默认「Polaris 闹钟」' },
        vibrate: { type: 'boolean', description: '是否震动，默认 true' },
      },
      required: ['hour', 'minute'],
      additionalProperties: true,
    },
    impl: { type: TOOL_PROVIDER.ANDROID_NATIVE, deviceTool: 'android.alarm.set' },
    configFields: [],
  },
  {
    id: 'android_sms',
    name: '手机短信',
    summary: '读取手机短信（只读）',
    description: '读取 Android 手机的短信（只读）：action=list 列出最近短信、search 按号码/正文关键词搜索、read 读取单条详情。需要手机在线且已授予短信权限。',
    provider: TOOL_PROVIDER.ANDROID_NATIVE,
    icon: '💬',
    category: '手机',
    risk: 'high',
    tags: ['android', 'sms', '短信'],
    available: true,
    enabledByDefault: true,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'search', 'read'], description: '操作：list 列出（默认）/ search 搜索 / read 读取单条' },
        limit: { type: 'integer', description: '数量，默认 10' },
        folder: { type: 'string', description: 'list 专用：inbox（默认）/ sent / all' },
        keyword: { type: 'string', description: 'search 专用：号码或正文关键词' },
        id: { type: 'integer', description: 'read 专用：短信 id' },
      },
      additionalProperties: true,
    },
    impl: {
      type: TOOL_PROVIDER.ANDROID_NATIVE,
      deviceToolMap: {
        list: 'android.sms.list',
        search: 'android.sms.search',
        read: 'android.sms.read',
      },
      defaultAction: 'list',
    },
    configFields: [],
  },
  {
    id: 'android_notification',
    name: '手机通知',
    summary: '在手机上发一条系统通知',
    description: '在用户当前连接的 Android 手机上发送一条系统通知。需要手机在线，且通知权限已开启。',
    provider: TOOL_PROVIDER.ANDROID_NATIVE,
    icon: '🔔',
    category: '手机',
    risk: 'low',
    tags: ['android', 'notification', '通知'],
    available: true,
    enabledByDefault: false,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '通知标题' },
        body: { type: 'string', description: '通知内容' },
      },
      additionalProperties: true,
    },
    impl: { type: TOOL_PROVIDER.ANDROID_NATIVE, deviceTool: 'android.notify' },
    configFields: [],
  },
  {
    id: 'android_app_status',
    name: '手机 App 状态',
    summary: '查看天权 App 版本与权限状态',
    description: '读取 Android 手机上 Polaris 天权 App 的版本号、通知使用权（通知监听是否已授权/已连接）、短信（读取/接收）与定位权限、后台服务状态，用于排查权限与版本问题。',
    provider: TOOL_PROVIDER.ANDROID_NATIVE,
    icon: '📱',
    category: '手机',
    risk: 'low',
    tags: ['android', 'status', 'app', '权限'],
    available: true,
    enabledByDefault: true,
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    impl: { type: TOOL_PROVIDER.ANDROID_NATIVE, deviceTool: 'android.app.status' },
    configFields: [],
  },
])

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function readState(dataDir) {
  const raw = readJson(externalToolsFile(dataDir), null)
  const tools = Array.isArray(raw?.tools) ? raw.tools : []
  return { version: 1, tools }
}

function writeState(dataDir, state) {
  const file = externalToolsFile(dataDir)
  writeJson(file, { version: 1, tools: state.tools })
  try { fs.chmodSync(file, 0o600) } catch {}
}

function normalizeExternalDefinition(raw) {
  const normalized = normalizeExternalTool(raw)
  return { ...normalized, config: plainObject(raw.config), enabledByDefault: raw.enabledByDefault === true }
}

export function listExternalToolDefinitions(dataDir) {
  const map = new Map(BUILTIN_EXTERNAL_TOOLS.map((tool) => [tool.id, { ...tool }]))
  for (const override of readState(dataDir).tools) {
    if (!override || !override.id) continue
    const id = String(override.id)
    if (override.deleted === true) {
      map.delete(id)
      continue
    }
    const base = map.get(id)
    map.set(id, {
      ...(base || {}),
      ...override,
      id,
      impl: { ...(base?.impl || {}), ...(override.impl || {}) },
    })
  }
  const out = []
  for (const raw of map.values()) {
    try {
      const def = normalizeExternalDefinition(raw)
      if (ALLOWED_PROVIDERS.has(def.provider)) out.push(def)
    } catch {}
  }
  return out.sort((a, b) => a.id.localeCompare(b.id))
}

export function getExternalToolDefinition(dataDir, id) {
  const key = String(id || '')
  return listExternalToolDefinitions(dataDir).find((tool) => tool.id === key) || null
}

export function isBuiltinExternalTool(id) {
  return BUILTIN_EXTERNAL_TOOLS.some((tool) => tool.id === id)
}

function assertCanManage(role) {
  if (!isOwnerOrMaintainer(role)) throw new Error(MANAGE_ERROR)
}

function validateCommon(def) {
  if (!TOOL_NAME_RE.test(def.id)) throw new Error('外接工具 id 只能是小写字母/数字/下划线，且以字母开头')
  if (!def.description) throw new Error('description 必填（给模型看的能力说明）')
  if (!def.summary) throw new Error('summary 必填（给用户看的一句话简介）')
  if (!ALLOWED_PROVIDERS.has(def.provider)) throw new Error(`不支持的外接工具 provider：${def.provider}`)
  if (!def.name) throw new Error('name 必填')

  const impl = def.impl || {}
  if (def.provider === TOOL_PROVIDER.ANDROID_NATIVE && def.available) {
    if (!isBuiltinExternalTool(def.id) || !IMPLEMENTED_ANDROID_TOOLS.has(def.id)) {
      throw new Error('该 Android 原生工具尚未接入执行层，不能设为可用')
    }
  }
  const config = def.config && typeof def.config === 'object' ? def.config : {}
  if (def.provider === TOOL_PROVIDER.MCP && def.available) {
    const hasStdio = typeof impl.command === 'string' && impl.command.trim()
    const hasHttp = typeof impl.url === 'string' && impl.url.trim()
    if (!hasStdio && !hasHttp) throw new Error('MCP 外接工具需要 impl.command（stdio）或 impl.url（Streamable HTTP）')
    if (hasHttp) {
      const resolved = resolveTemplateValue(impl.url, { config })
      let url
      try { url = new URL(String(resolved || '')) } catch { throw new Error(`impl.url 不合法：${resolved || impl.url}`) }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('impl.url 必须是 http/https')
    }
  }
  if (def.provider === TOOL_PROVIDER.HTTP) {
    const resolved = resolveTemplateValue(impl.url, { config })
    let url
    try { url = new URL(String(resolved || '')) } catch { throw new Error('HTTP 外接工具需要合法的 impl.url') }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('impl.url 必须是 http/https')
  }
}

function buildDefinition(input) {
  return normalizeExternalDefinition({
    ...input,
    class: 'external',
    source: 'external',
    scope: 'external',
    access: 'all',
    configScope: 'global',
    enabledByDefault: input.enabledByDefault === true,
    available: input.available !== false,
  })
}

async function discoverIfNeeded(def) {
  if (def.provider !== TOOL_PROVIDER.MCP || !def.available) return def
  let found
  try {
    found = await mcpProvider.discover(def, {})
  } catch (err) {
    throw new Error(`MCP 服务连接/发现失败：${err?.message || err}`)
  }
  const impl = { ...def.impl, tool: found.tool }
  const inputSchema = found.inputSchema ? normalizeInputSchema(found.inputSchema) : def.inputSchema
  return { ...def, impl, inputSchema }
}

export async function createExternalTool(dataDir, input = {}, { role, reservedNames = [] } = {}) {
  assertCanManage(role)
  const id = String(input.id || '').trim()
  if (!id) throw new Error('工具 id 必填')
  if (!TOOL_NAME_RE.test(id)) throw new Error('外接工具 id 只能是小写字母/数字/下划线，且以字母开头')
  if (reservedNames.includes(id)) throw new Error(`工具 "${id}" 已存在（系统工具或用户工具），id 必须全局唯一`)
  if (listExternalToolDefinitions(dataDir).some((tool) => tool.id === id)) {
    throw new Error(`外接工具 "${id}" 已存在`)
  }
  if (input.provider === undefined || input.provider === null || input.provider === '') throw new Error('外接工具 provider 必填')

  let def = buildDefinition({
    ...input,
    id,
    summary: normalizeToolSummary(input.summary),
    tags: normalizeTags(input.tags),
    configFields: normalizeConfigFields(input.configFields),
    inputSchema: normalizeInputSchema(input.inputSchema),
  })
  validateCommon(def)
  def = await discoverIfNeeded(def)
  validateCommon(def)

  const state = readState(dataDir)
  state.tools = state.tools.filter((tool) => tool?.id !== def.id)
  state.tools.push(def)
  writeState(dataDir, state)
  return def
}

export async function updateExternalTool(dataDir, id, patch = {}, { role } = {}) {
  assertCanManage(role)
  const key = String(id || '')
  const current = getExternalToolDefinition(dataDir, key)
  if (!current) throw new Error(`外接工具 "${key}" 不存在`)
  const clean = Object.fromEntries(Object.entries(patch || {}).filter(([, value]) => value !== undefined))
  const nextProvider = clean.provider !== undefined ? clean.provider : current.provider
  const providerChanged = nextProvider !== current.provider
  const impl = providerChanged
    ? { ...(clean.impl || {}), type: nextProvider }
    : { ...current.impl, ...(clean.impl || {}), type: nextProvider }

  let def = buildDefinition({
    ...current,
    ...clean,
    id: key,
    provider: nextProvider,
    impl,
    summary: clean.summary !== undefined ? normalizeToolSummary(clean.summary) : current.summary,
    tags: clean.tags !== undefined ? normalizeTags(clean.tags) : current.tags,
    configFields: clean.configFields !== undefined ? normalizeConfigFields(clean.configFields) : current.configFields,
    config: clean.config !== undefined ? { ...current.config, ...plainObject(clean.config) } : current.config,
    inputSchema: clean.inputSchema !== undefined
      ? normalizeInputSchema(clean.inputSchema)
      : (providerChanged || clean.impl !== undefined ? normalizeInputSchema(null) : current.inputSchema),
  })
  validateCommon(def)
  if (def.provider === TOOL_PROVIDER.MCP && def.available && (clean.impl !== undefined || providerChanged || clean.available === true || clean.inputSchema === undefined)) {
    def = await discoverIfNeeded(def)
  }
  validateCommon(def)

  const state = readState(dataDir)
  state.tools = state.tools.filter((tool) => tool?.id !== key)
  state.tools.push(def)
  writeState(dataDir, state)
  return def
}

export function deleteExternalTool(dataDir, id, { role } = {}) {
  assertCanManage(role)
  const key = String(id || '')
  if (isBuiltinExternalTool(key)) {
    throw new Error(`内置外接工具 "${key}" 不能删除，可以 update 为 available:false`)
  }
  const state = readState(dataDir)
  const before = state.tools.length
  state.tools = state.tools.filter((tool) => tool?.id !== key)
  if (state.tools.length === before) throw new Error(`外接工具 "${key}" 不存在`)
  writeState(dataDir, state)
  return { id: key }
}

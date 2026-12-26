/**
 * 统一工具定义。
 *
 * 三类来源最终都归一成同一个结构，执行层按 provider 分发（tool-providers/）：
 *   - 内置工具：ToolRegistry 里注册的本地工具 + 设备工具（builtin / device）
 *   - 用户工具：data/tools/<ownerId>/<name>/（本地 stdio MCP server，local-mcp）
 *   - 外接工具：data/external-tools.json + 内置定义（android-native / mcp / http）
 *
 * 新增 provider：在 tool-providers/ 加一个模块并登记，不用改工具注册表。
 */

export const TOOL_CLASS = Object.freeze({
  JARVIS: 'jarvis',
  EXTERNAL: 'external',
})

export const TOOL_PROVIDER = Object.freeze({
  BUILTIN: 'builtin',
  DEVICE: 'device',
  LOCAL_MCP: 'local-mcp',
  ANDROID_NATIVE: 'android-native',
  MCP: 'mcp',
  HTTP: 'http',
})

export const EXTERNAL_PROVIDERS = Object.freeze([
  TOOL_PROVIDER.ANDROID_NATIVE,
  TOOL_PROVIDER.MCP,
  TOOL_PROVIDER.HTTP,
])

export const TOOL_NAME_RE = /^[a-z][a-z0-9_]*$/
const RISKS = new Set(['low', 'medium', 'high'])

export function isOwnerOrMaintainer(role) {
  return role === 'owner' || role === 'maintainer'
}

/** 前端展示用的一句话简介：去掉多余空白，限制长度。 */
export function normalizeToolSummary(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
}

export function normalizeTags(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.map((item) => String(item ?? '').trim()).filter(Boolean))].slice(0, 20)
}

/** 配置字段定义：{ key, label?, secret?, placeholder? } */
export function normalizeConfigFields(fields) {
  if (!Array.isArray(fields)) return []
  const out = []
  const seen = new Set()
  for (const field of fields) {
    if (!field || typeof field !== 'object') continue
    const key = String(field.key ?? '').trim()
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key) || seen.has(key)) continue
    seen.add(key)
    out.push({
      key,
      label: String(field.label ?? key),
      ...(field.secret === true ? { secret: true } : {}),
      ...(field.placeholder ? { placeholder: String(field.placeholder) } : {}),
    })
  }
  return out
}

export function normalizeInputSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {}, additionalProperties: true }
  }
  return {
    type: 'object',
    ...schema,
    properties: schema.properties && typeof schema.properties === 'object' ? schema.properties : {},
  }
}

/** 归一化统一工具定义（catalog / 执行层共用）。 */
export function normalizeTool(def = {}) {
  const id = String(def.id || def.name || '').trim()
  if (!id) throw new Error('工具缺少 id/name')
  if (!TOOL_NAME_RE.test(id)) throw new Error(`工具 id 不合法：${id}`)

  const klass = def.class === TOOL_CLASS.EXTERNAL ? TOOL_CLASS.EXTERNAL : TOOL_CLASS.JARVIS
  const provider = Object.values(TOOL_PROVIDER).includes(def.provider)
    ? def.provider
    : (klass === TOOL_CLASS.EXTERNAL ? TOOL_PROVIDER.MCP : TOOL_PROVIDER.LOCAL_MCP)
  const access = klass === TOOL_CLASS.EXTERNAL ? 'all' : (def.access === 'owner' ? 'owner' : 'all')
  const configScope = klass === TOOL_CLASS.EXTERNAL ? 'global' : 'user'
  const impl = (def.impl && typeof def.impl === 'object' && !Array.isArray(def.impl))
    ? { ...def.impl }
    : { type: provider }
  if (!impl.type) impl.type = provider

  return {
    id,
    name: String(def.name || id),
    summary: normalizeToolSummary(def.summary || ''),
    description: String(def.description || ''),
    class: klass,
    kind: 'tool',
    provider,
    access,
    risk: RISKS.has(def.risk) ? def.risk : '',
    icon: String(def.icon || ''),
    category: String(def.category || ''),
    tags: normalizeTags(def.tags),
    configScope,
    configFields: normalizeConfigFields(def.configFields),
    inputSchema: normalizeInputSchema(def.inputSchema),
    available: def.available !== false,
    enabledByDefault: def.enabledByDefault === true,
    globalEnabled: def.globalEnabled !== false,
    ownerId: def.ownerId || null,
    source: String(def.source || (klass === TOOL_CLASS.EXTERNAL ? 'external' : (def.ownerId ? 'user' : 'system'))),
    scope: String(def.scope || (klass === TOOL_CLASS.EXTERNAL ? 'external' : (def.ownerId ? 'user' : 'system'))),
    version: String(def.version || ''),
    createdAt: def.createdAt || null,
    updatedAt: def.updatedAt || null,
    impl,
  }
}

/** 系统工具 / 用户工具算 Jarvis（本地）工具。 */
export function normalizeJarvisTool(def = {}) {
  const id = def.id || def.name
  return normalizeTool({
    ...def,
    id,
    name: def.name || id,
    class: TOOL_CLASS.JARVIS,
    provider: def.provider || TOOL_PROVIDER.LOCAL_MCP,
    source: def.source || (def.ownerId ? 'user' : 'system'),
    scope: def.scope || (def.ownerId ? 'user' : 'system'),
  })
}

/** 外接工具：全局定义，所有用户都可启用/停用。 */
export function normalizeExternalTool(def = {}) {
  const id = def.id || def.name
  const provider = def.provider || def.impl?.type || TOOL_PROVIDER.MCP
  return normalizeTool({
    ...def,
    id,
    name: def.name || id,
    class: TOOL_CLASS.EXTERNAL,
    provider,
    access: 'all',
    configScope: 'global',
    source: 'external',
    scope: 'external',
    enabledByDefault: def.enabledByDefault === true,
    impl: { ...(def.impl || {}), type: provider },
  })
}

export function canAccessTool(def, role) {
  if (def?.access !== 'owner') return true
  return isOwnerOrMaintainer(role)
}

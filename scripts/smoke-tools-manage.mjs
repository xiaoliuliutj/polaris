/**
 * 批次 2 冒烟（秒级，不启动服务）：工具管理
 *   - 工具目录（内置 / 用户 / 外接）与每用户启停/配置
 *   - 用户工具 _meta CRUD（创建 / 更新 / 删除 / 启停 / 权限 / 模板 / 名称冲突）与 stdio MCP 执行
 *   - 外接工具：android-native 设备路由 + 外接 MCP（stdio）+ 外接 HTTP（模板 / 密钥）+ 管理权限 / 内置保护
 */
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { ToolRegistry } from '../service/core/tools.mjs'
import { listCatalog, getCatalogTool, updateCatalogTool, BUILTIN_TOOL_META } from '../service/core/tool-catalog.mjs'
import { findUserTool, listUserToolManifests } from '../service/core/user-tools.mjs'
import { listExternalToolDefinitions } from '../service/core/external-tools.mjs'
import { readToolSettings } from '../service/core/tool-settings.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// 数据目录放在仓库根下，用户工具子进程可向上解析到 node_modules（与真实部署 data/tools 一致）
const tmp = fs.mkdtempSync(path.join(ROOT, '.smoke-tools-'))
const dataDir = path.join(tmp, 'data')

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

async function rejects(fn, pattern) {
  try {
    await fn()
    return false
  } catch (err) {
    return pattern ? pattern.test(String(err?.message || err)) : true
  }
}

function echoToolCode(name, note = '') {
  return [
    "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'",
    "import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'",
    "import { z } from 'zod'",
    '',
    `const server = new McpServer({ name: '${name}', version: '1.0.0' })`,
    '',
    'server.tool(',
    `  '${name}',`,
    `  '冒烟用回声工具 ${note}',`,
    "  { text: z.string().describe('要回显的文本') },",
    '  async (args) => {',
    '    return {',
    '      content: [{',
    "        type: 'text',",
    '        text: JSON.stringify({',
    '          echo: args.text,',
    "          user: process.env.POLARIS_USER_ID || '',",
    "          role: process.env.POLARIS_ROLE || '',",
    "          owner: process.env.POLARIS_TOOL_OWNER_ID || '',",
    "          config: process.env.POLARIS_TOOL_CONFIG || '',",
    `          note: '${note}',`,
    '        }),',
    '      }],',
    '    }',
    '  }',
    ')',
    '',
    'await server.connect(new StdioServerTransport())',
    '',
  ].join('\n')
}

function mcpDemoCode() {
  return [
    "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'",
    "import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'",
    "import { z } from 'zod'",
    '',
    "const server = new McpServer({ name: 'mcp_demo', version: '1.0.0' })",
    '',
    'server.tool(',
    "  'mcp_demo',",
    "  '外接 MCP 冒烟工具',",
    "  { text: z.string().describe('要回显的文本') },",
    '  async (args) => ({',
    '    content: [{',
    "      type: 'text',",
    '      text: JSON.stringify({',
    '        echo: args.text,',
    "        token: process.env.DEMO_TOKEN || '',",
    "        user: process.env.POLARIS_USER_ID || '',",
    '      }),',
    '    }],',
    '  })',
    ')',
    '',
    'await server.connect(new StdioServerTransport())',
    '',
  ].join('\n')
}

const deviceCalls = []
const devices = {
  list: () => [],
  call: async (userId, tool, args, options) => {
    deviceCalls.push({ userId, tool, args, options })
    return { ok: true, tool, args }
  },
}
const memory = {
  add: (userId, entry) => ({ ok: true, userId, ...entry }),
  list: () => [],
}
const httpHits = []
const fakeApi = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1')
  if (u.pathname === '/weather') {
    const query = Object.fromEntries(u.searchParams)
    httpHits.push({ method: req.method, query, apiKey: req.headers['x-api-key'] || '' })
    if (query.city === 'boom') {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'boom' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ city: query.city, key: query.key, extra: query.days || '', echoedKey: req.headers['x-api-key'] || '' }))
    return
  }
  if (u.pathname === '/post') {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      let json = {}
      try { json = JSON.parse(body || '{}') } catch {}
      httpHits.push({ method: 'POST', query: Object.fromEntries(u.searchParams), body: json })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, got: json }))
    })
    return
  }
  res.writeHead(404, { 'content-type': 'application/json' })
  res.end('{"error":"not found"}')
})
await new Promise((resolve) => fakeApi.listen(0, '127.0.0.1', resolve))
const apiBase = `http://127.0.0.1:${fakeApi.address().port}`

let registry = null
try {
  registry = new ToolRegistry({
    devices,
    memory,
    files: null,
    config: { limits: { execTimeoutMs: 60000 }, _dataDir: dataDir },
    dataDir,
    scheduleStore: null,
  })
  const ownerCtx = { userId: 'u1', role: 'owner' }
  const owner2Ctx = { userId: 'u2', role: 'owner' }
  const userCtx = { userId: 'u2', role: 'user' }
  const otherCtx = { userId: 'u3', role: 'user' }
  const catalog = (ctx, query = '') => listCatalog({ dataDir, tools: registry, userId: ctx.userId, role: ctx.role, query })
  const schemaNames = (ctx) => registry.schemas({ userId: ctx.userId, role: ctx.role }).map((t) => t.name)

  // ---- 工具目录 ----
  const idsOwner = catalog(ownerCtx).map((t) => t.id)
  check('目录含内置工具（memory.add / state / _meta / exec.run）', ['memory.add', 'state', '_meta', 'exec.run'].every((id) => idsOwner.includes(id)), idsOwner.join(','))
  check('目录含内置外接工具 android_*', catalog(ownerCtx).some((t) => t.id === 'android_location' && t.class === 'external' && t.source === 'external')
    && idsOwner.includes('android_sms') && idsOwner.includes('android_notification'), idsOwner.join(','))
  check('owner 能看到 ownerOnly 工具（image.generate）', idsOwner.includes('image.generate'))
  const idsUser = catalog(otherCtx).map((t) => t.id)
  check('普通用户看不到 ownerOnly 工具', !idsUser.includes('image.generate') && idsUser.includes('memory.add'))
  const memView = catalog(ownerCtx).find((t) => t.id === 'memory.add')
  check('内置工具带 summary/icon/category/risk', memView?.summary === BUILTIN_TOOL_META['memory.add'].summary && !!memView?.icon && !!memView?.category && !!memView?.risk, JSON.stringify(memView))
  check('外接内置工具默认启用（location=true, notification=false）', catalog(ownerCtx).find((t) => t.id === 'android_location')?.enabled === true
    && catalog(ownerCtx).find((t) => t.id === 'android_notification')?.enabled === false)
  const qList = catalog(ownerCtx, '长期记忆')
  check('目录关键词过滤', qList.some((t) => t.id === 'memory.add') && qList.some((t) => t.id === 'memory.list')
    && !qList.some((t) => t.id === 'state'), qList.map((t) => t.id).join(','))

  // ---- 每用户启停 ----
  const offMem = updateCatalogTool({ dataDir, tools: registry, ...ownerCtx, id: 'memory.add', body: { enabled: false } })
  check('停用内置工具（按用户）', offMem.enabled === false && catalog(ownerCtx).find((t) => t.id === 'memory.add')?.enabled === false)
  check('停用后 schemas 排除、execute 拒绝', !schemaNames(ownerCtx).includes('memory.add')
    && await rejects(() => registry.execute('memory.add', { content: 'x' }, ownerCtx), /已停用/))
  check('停用只影响当前用户', schemaNames(owner2Ctx).includes('memory.add'))
  updateCatalogTool({ dataDir, tools: registry, ...ownerCtx, id: 'memory.add', body: { enabled: true } })
  check('重新启用恢复', schemaNames(ownerCtx).includes('memory.add'))
  check('android_app_status 已接入（可用、默认启用）', catalog(ownerCtx).find((t) => t.id === 'android_app_status')?.available === true
    && catalog(ownerCtx).find((t) => t.id === 'android_app_status')?.enabled === true)

  // ---- _meta 模板 / 列表 ----
  const tpl = await registry.execute('_meta', { action: 'get_tool_template', name: 'smoke_echo', description: '冒烟回声' }, userCtx)
  check('_meta 模板是完整 stdio MCP server', /server\.connect\(new StdioServerTransport\(\)\)/.test(tpl.data) && tpl.data.includes("'smoke_echo'"))
  const list0 = await registry.execute('_meta', { action: 'list_tools' }, otherCtx)
  check('_meta list_tools 列出系统工具并隐藏 ownerOnly', /memory\.add/.test(list0.data) && !/image\.generate/.test(list0.data), list0.data.slice(0, 200))

  // ---- 用户工具 CRUD + 执行 ----
  const created = await registry.execute('_meta', {
    action: 'create_tool',
    name: 'smoke_echo',
    description: '冒烟回声工具：回显文本和调用者信息',
    summary: '冒烟回声测试工具',
    code: echoToolCode('smoke_echo', 'v1'),
    configFields: [
      { key: 'apiKey', label: '密钥', secret: true },
      { key: 'note', label: '备注' },
    ],
  }, userCtx)
  check('create_tool 创建用户工具（普通用户可创建）', /已创建/.test(created.data) && fs.existsSync(path.join(dataDir, 'tools', 'u2', 'smoke_echo', 'index.mjs')), created.data)
  const manifest = findUserTool(dataDir, 'smoke_echo')
  check('manifest 含发现的 inputSchema 与创建者', manifest?.inputSchema?.properties?.text?.type === 'string' && manifest?.mcpTool === 'smoke_echo'
    && manifest?.ownerId === 'u2' && manifest?.summary === '冒烟回声测试工具', JSON.stringify(manifest))
  check('所有用户目录可见用户工具', catalog(owner2Ctx).some((t) => t.id === 'smoke_echo' && t.source === 'user' && t.ownerId === 'u2' && t.configEditable === true))
  check('schemas 含用户工具且带参数', registry.schemas({ userId: 'u1', role: 'owner' }).some((t) => t.name === 'smoke_echo' && t.inputSchema.properties.text?.type === 'string'))
  const echo1 = await registry.execute('smoke_echo', { text: '喵' }, { userId: 'u1', role: 'user' })
  const echo1Json = JSON.parse(echo1.data)
  check('用户工具执行（stdio MCP）回显 + 调用者 env', echo1Json.echo === '喵' && echo1Json.user === 'u1' && echo1Json.role === 'user' && echo1Json.owner === 'u2', echo1.data)

  // 用户工具配置 / 密钥
  const cfgSaved = updateCatalogTool({
    dataDir, tools: registry, ...ownerCtx, id: 'smoke_echo',
    body: { enabled: true, config: { note: '来自设置页' }, secrets: { apiKey: 'tok-secret-9' } },
  })
  check('设置页保存用户工具配置/密钥（密钥不回显）', cfgSaved.config?.note === '来自设置页' && cfgSaved.config?.apiKey === undefined && cfgSaved.hasSecrets?.apiKey === true, JSON.stringify({ c: cfgSaved.config, h: cfgSaved.hasSecrets }))
  const settingsFile = readToolSettings(dataDir, 'u1')
  check('配置写入每用户 tools.json', settingsFile.secrets?.smoke_echo?.apiKey === 'tok-secret-9' && settingsFile.config?.smoke_echo?.note === '来自设置页')
  const echo2 = await registry.execute('smoke_echo', { text: '配置' }, { userId: 'u1', role: 'user' })
  const echo2Cfg = JSON.parse(JSON.parse(echo2.data).config || '{}')
  check('执行时 POLARIS_TOOL_CONFIG 注入 config+secrets', echo2Cfg.apiKey === 'tok-secret-9' && echo2Cfg.note === '来自设置页', JSON.stringify(echo2.data))

  // 名称冲突 / 语法错误 / 权限
  check('用户工具不能占用系统工具名', await rejects(() => registry.execute('_meta', { action: 'create_tool', name: 'state', description: 'x', summary: 'x', code: echoToolCode('state') }, userCtx), /系统工具/))
  check('用户工具不能占用外接工具名', await rejects(() => registry.execute('_meta', { action: 'create_tool', name: 'android_location', description: 'x', summary: 'x', code: echoToolCode('android_location') }, userCtx), /外接工具/))
  check('用户工具重名拒绝', await rejects(() => registry.execute('_meta', { action: 'create_tool', name: 'smoke_echo', description: 'x', summary: 'x', code: echoToolCode('smoke_echo') }, userCtx), /已存在/))
  check('用户工具名非法拒绝', await rejects(() => registry.execute('_meta', { action: 'create_tool', name: 'Bad-Name', description: 'x', summary: 'x', code: echoToolCode('bad') }, userCtx), /小写字母/))
  check('语法错误拒绝且清理目录', await rejects(() => registry.execute('_meta', { action: 'create_tool', name: 'bad_tool', description: 'x', summary: 'x', code: 'this is not valid javascript {{{' }, userCtx), /语法错误/)
    && !fs.existsSync(path.join(dataDir, 'tools', 'u2', 'bad_tool')))
  check('其他普通用户不能修改/删除别人的工具', await rejects(() => registry.execute('_meta', { action: 'update_tool', name: 'smoke_echo', code: echoToolCode('smoke_echo', 'v2') }, otherCtx), /属于其他用户/)
    && await rejects(() => registry.execute('_meta', { action: 'delete_tool', name: 'smoke_echo' }, otherCtx), /属于其他用户/))
  const updated = await registry.execute('_meta', { action: 'update_tool', name: 'smoke_echo', code: echoToolCode('smoke_echo', 'v2') }, userCtx)
  check('创建者更新工具（版本递增 + 重新发现 schema）', /v1\.0\.1/.test(updated.data) && findUserTool(dataDir, 'smoke_echo').version === '1.0.1', updated.data)
  const echo3 = await registry.execute('smoke_echo', { text: 'v2' }, { userId: 'u1', role: 'user' })
  check('更新后的工具代码生效', JSON.parse(echo3.data).note === 'v2', echo3.data)
  const ownerEdit = await registry.execute('_meta', { action: 'update_tool', name: 'smoke_echo', summary: '冒烟回声（主人改）' }, ownerCtx)
  check('主人可更新任意用户工具', /已更新到 v1\.0\.2/.test(ownerEdit.data) && findUserTool(dataDir, 'smoke_echo').summary === '冒烟回声（主人改）', ownerEdit.data)

  // 启停（全局）/ access=owner
  const toggledOff = await registry.execute('_meta', { action: 'toggle_tool', name: 'smoke_echo', enabled: false }, userCtx)
  check('toggle_tool 禁用工具', /已禁用/.test(toggledOff.data) && !schemaNames(ownerCtx).includes('smoke_echo')
    && await rejects(() => registry.execute('smoke_echo', { text: 'x' }, ownerCtx), /已停用/))
  await registry.execute('_meta', { action: 'toggle_tool', name: 'smoke_echo', enabled: true }, userCtx)
  check('toggle_tool 重新启用', schemaNames(ownerCtx).includes('smoke_echo'))

  await registry.execute('_meta', {
    action: 'create_tool', name: 'owner_only_tool', description: '仅主人可用的只回声', summary: '仅主人可用测试',
    code: echoToolCode('owner_only_tool'), access: 'owner',
  }, userCtx)
  check('access=owner 用户工具仅主人可见', catalog(ownerCtx).some((t) => t.id === 'owner_only_tool')
    && !catalog(otherCtx).some((t) => t.id === 'owner_only_tool') && !schemaNames(otherCtx).includes('owner_only_tool'))
  check('普通用户执行 access=owner 工具被拒绝', await rejects(() => registry.execute('owner_only_tool', { text: 'x' }, otherCtx), /仅 owner/)
    && (await registry.execute('owner_only_tool', { text: '主人' }, ownerCtx)).ok === true)
  const delRes = await registry.execute('_meta', { action: 'delete_tool', name: 'owner_only_tool' }, userCtx)
  check('delete_tool 删除用户工具', /已删除/.test(delRes.data) && !findUserTool(dataDir, 'owner_only_tool') && !schemaNames(ownerCtx).includes('owner_only_tool'))

  // ---- 外接工具：android-native ----
  const locRes = await registry.execute('android_location', { fresh: true }, ownerCtx)
  check('android_location 路由到设备通道 android.location', locRes.ok === true && deviceCalls.some((c) => c.userId === 'u1' && c.tool === 'android.location' && c.args.fresh === true))
  await registry.execute('android_sms', { action: 'search', keyword: '银行' }, ownerCtx)
  check('android_sms 按 action 路由并去掉 action 参数', deviceCalls.some((c) => c.tool === 'android.sms.search' && c.args.keyword === '银行' && !('action' in c.args)))
  check('android_sms 未知 action 报错', await rejects(() => registry.execute('android_sms', { action: 'delete' }, ownerCtx), /不支持的 action/))
  check('android_notification 默认不启用', !schemaNames(ownerCtx).includes('android_notification'))
  updateCatalogTool({ dataDir, tools: registry, ...ownerCtx, id: 'android_notification', body: { enabled: true } })
  await registry.execute('android_notification', { title: 'hi', body: 'there' }, ownerCtx)
  check('启用后 android_notification 可执行并进入 schemas', deviceCalls.some((c) => c.tool === 'android.notify' && c.args.title === 'hi') && schemaNames(ownerCtx).includes('android_notification'))
  await registry.execute('android_app_status', {}, ownerCtx)
  check('外接工具 android_app_status 已接入并路由到 android.app.status', schemaNames(ownerCtx).includes('android_app_status')
    && deviceCalls.some((c) => c.tool === 'android.app.status'))
  updateCatalogTool({ dataDir, tools: registry, ...ownerCtx, id: 'android_location', body: { enabled: false } })
  check('外接工具启停按用户隔离', !schemaNames(ownerCtx).includes('android_location') && schemaNames(otherCtx).includes('android_location')
    && await rejects(() => registry.execute('android_location', {}, ownerCtx), /已停用/))
  const extList = await registry.execute('_meta', { action: 'list_external_tools' }, ownerCtx)
  check('_meta list_external_tools 列出内置外接工具', /android_location/.test(extList.data) && /android-native/.test(extList.data), extList.data.slice(0, 200))

  // ---- 外接工具：HTTP（模板 + 密钥） ----
  check('普通用户不能管理外接工具', await rejects(() => registry.execute('_meta', {
    action: 'create_external_tool', id: 'x_http', name: 'x', summary: 'x', description: 'x', provider: 'http', impl: { url: `${apiBase}/weather` },
  }, otherCtx), /主人或主会话/))
  check('外接工具不能占用系统工具名', await rejects(() => registry.execute('_meta', {
    action: 'create_external_tool', id: 'state', name: 'x', summary: 'x', description: 'x', provider: 'http', impl: { url: `${apiBase}/weather` },
  }, ownerCtx), /系统工具/))
  check('外接工具不能占用用户工具名', await rejects(() => registry.execute('_meta', {
    action: 'create_external_tool', id: 'smoke_echo', name: 'x', summary: 'x', description: 'x', provider: 'http', impl: { url: `${apiBase}/weather` },
  }, ownerCtx), /全局唯一/))
  const createHttp = await registry.execute('_meta', {
    action: 'create_external_tool',
    id: 'http_weather',
    name: '测试天气 API',
    summary: '测试用 HTTP 外接工具',
    description: '调用测试 HTTP 服务查询天气',
    provider: 'http',
    icon: '🌤️',
    category: '测试',
    risk: 'low',
    tags: ['test', 'http'],
    inputSchema: {
      type: 'object',
      properties: { city: { type: 'string', description: '城市' }, days: { type: 'number', description: '天数' } },
      required: ['city'],
    },
    configFields: [{ key: 'apiKey', label: 'API Key', secret: true }],
    config: { apiKey: 'secret-key-1', baseUrl: apiBase },
    impl: {
      url: '{{config.baseUrl}}/weather',
      method: 'GET',
      headers: { 'x-api-key': '{{config.apiKey}}' },
      query: { key: '{{config.apiKey}}', city: '{{args.city}}', days: '{{args.days}}' },
    },
  }, ownerCtx)
  check('create_external_tool（http）创建成功', /已创建/.test(createHttp.data), createHttp.data)
  const httpView = catalog(ownerCtx).find((t) => t.id === 'http_weather')
  check('外接 http 工具默认未启用、owner 可管理', httpView?.class === 'external' && httpView?.provider === 'http' && httpView?.enabled === false && httpView?.manageable === true, JSON.stringify(httpView))
  check('普通用户 view 不可管理外接工具', catalog(otherCtx).find((t) => t.id === 'http_weather')?.manageable === false
    && catalog(otherCtx).find((t) => t.id === 'http_weather')?.configEditable === false)
  check('未启用外接工具不可执行', await rejects(() => registry.execute('http_weather', { city: '北京' }, ownerCtx), /已停用/))
  updateCatalogTool({ dataDir, tools: registry, ...ownerCtx, id: 'http_weather', body: { enabled: true } })
  check('启用后进入 schemas', schemaNames(ownerCtx).includes('http_weather'))
  const httpRes = await registry.execute('http_weather', { city: '北京', days: 2 }, ownerCtx)
  const lastHit = httpHits[httpHits.length - 1]
  check('HTTP 外接工具执行：query/headers 模板替换', httpRes.data?.status === 200 && httpRes.data?.data?.city === '北京' && httpRes.data?.data?.key === 'secret-key-1'
    && httpRes.data?.data?.extra === '2' && lastHit?.apiKey === 'secret-key-1' && lastHit?.query?.key === 'secret-key-1', JSON.stringify(httpRes.data))
  check('HTTP 非 2xx 转成工具错误', await rejects(() => registry.execute('http_weather', { city: 'boom' }, ownerCtx), /HTTP 500/))
  const ownerDetail = getCatalogTool({ dataDir, tools: registry, ...ownerCtx, id: 'http_weather' })
  check('owner 详情：非密钥配置可见、密钥只返回 hasSecrets', ownerDetail.config?.baseUrl === apiBase && ownerDetail.config?.apiKey === undefined && ownerDetail.hasSecrets?.apiKey === true, JSON.stringify(ownerDetail))
  const userDetail = getCatalogTool({ dataDir, tools: registry, ...otherCtx, id: 'http_weather' })
  check('普通用户详情不暴露外接配置', Object.keys(userDetail.config || {}).length === 0)
  check('普通用户不能改外接配置', await rejects(() => updateCatalogTool({ dataDir, tools: registry, ...otherCtx, id: 'http_weather', body: { config: { apiKey: 'x' } } }), /主人通过 _meta/))
  check('内置外接工具不能删除', await rejects(() => registry.execute('_meta', { action: 'delete_external_tool', id: 'android_location' }, ownerCtx), /内置外接工具/))

  // ---- 外接工具：MCP（stdio） ----
  const mcpScript = path.join(tmp, 'mcp-demo.mjs')
  fs.writeFileSync(mcpScript, mcpDemoCode(), 'utf8')
  const createMcp = await registry.execute('_meta', {
    action: 'create_external_tool',
    id: 'mcp_demo',
    name: 'MCP 测试工具',
    summary: '测试 stdio MCP 外接工具',
    description: '测试用 stdio MCP 外接工具：回显文本和环境变量 token',
    provider: 'mcp',
    enabledByDefault: true,
    configFields: [{ key: 'token', label: 'Token', secret: true }],
    config: { token: 'tok-mcp-7' },
    impl: { command: process.execPath, args: [mcpScript], env: { DEMO_TOKEN: '{{config.token}}' } },
  }, ownerCtx)
  check('create_external_tool（mcp）发现 schema', /已创建/.test(createMcp.data), createMcp.data)
  const mcpDef = listExternalToolDefinitions(dataDir).find((t) => t.id === 'mcp_demo')
  check('mcp 外接工具存下工具名与 inputSchema', mcpDef?.impl?.tool === 'mcp_demo' && mcpDef?.inputSchema?.properties?.text?.type === 'string', JSON.stringify(mcpDef?.inputSchema))
  check('mcp 外接工具默认启用进入 schemas', schemaNames(otherCtx).includes('mcp_demo'))
  const mcpRes = await registry.execute('mcp_demo', { text: 'hi mcp' }, { userId: 'u3', role: 'user' })
  const mcpJson = JSON.parse(mcpRes.data)
  check('MCP 外接工具执行 + env 模板密钥注入', mcpJson.echo === 'hi mcp' && mcpJson.token === 'tok-mcp-7' && mcpJson.user === 'u3', mcpRes.data)
  const updatedExt = await registry.execute('_meta', { action: 'update_external_tool', id: 'mcp_demo', available: false }, ownerCtx)
  check('update_external_tool 设为待接入', /待接入/.test(updatedExt.data) && !schemaNames(otherCtx).includes('mcp_demo')
    && await rejects(() => registry.execute('mcp_demo', { text: 'x' }, otherCtx), /待接入/))
  const restoredExt = await registry.execute('_meta', { action: 'update_external_tool', id: 'mcp_demo', available: true }, ownerCtx)
  check('update_external_tool 恢复可用（重新发现）', /可用/.test(restoredExt.data) && schemaNames(otherCtx).includes('mcp_demo'))
  const delExt = await registry.execute('_meta', { action: 'delete_external_tool', id: 'mcp_demo' }, ownerCtx)
  const delHttp = await registry.execute('_meta', { action: 'delete_external_tool', id: 'http_weather' }, ownerCtx)
  check('delete_external_tool 删除自定义外接工具', /已删除/.test(delExt.data) && /已删除/.test(delHttp.data)
    && !catalog(ownerCtx).some((t) => t.id === 'mcp_demo' || t.id === 'http_weather'))

  // ---- 清理用户工具 ----
  const delUser = await registry.execute('_meta', { action: 'delete_tool', name: 'smoke_echo' }, userCtx)
  check('删除用户工具后目录/目录列表清理干净', /已删除/.test(delUser.data) && listUserToolManifests(dataDir).length === 0 && !schemaNames(ownerCtx).includes('smoke_echo'))
} catch (err) {
  failed++
  console.error('❌ 冒烟异常：', err)
} finally {
  try { await new Promise((resolve) => fakeApi.close(resolve)) } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

console.log(`\n${failed ? '❌' : '✅'} 工具管理冒烟：${passed} 通过，${failed} 失败`)
process.exit(failed ? 1 : 0)

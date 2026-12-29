/**
 * 工具目录（App 设置页工具管理用）：
 * 把内置工具 / 用户工具 / 外接工具统一成可展示、可启停、可配置的目录。
 * 执行仍走 ToolRegistry + tool-providers；这里只负责元数据、分组和每用户启停/配置。
 */
import {
  isOwnerOrMaintainer,
  canAccessTool,
} from './tool-definition.mjs'
import { listUserToolManifests, userToolToDefinition } from './user-tools.mjs'
import { listExternalToolDefinitions } from './external-tools.mjs'
import {
  isToolEnabled,
  setToolEnabled,
  getToolConfig,
  setToolConfig,
  setToolSecret,
  hasToolSecret,
} from './tool-settings.mjs'

/** 内置工具的展示元数据（简简介 / 图标 / 分类 / 风险）。没登记的工具用默认值。 */
export const BUILTIN_TOOL_META = Object.freeze({
  'memory.add': { summary: '写入一条长期记忆', icon: '🧠', category: '记忆', risk: 'low' },
  'memory.list': { summary: '列出长期记忆', icon: '🧠', category: '记忆', risk: 'low' },
  'file.write': { summary: '生成文本文件并发回给用户', icon: '📄', category: '文件', risk: 'low' },
  'image.generate': { summary: 'AI 生成图片 / 图生图（直接发回给用户）', icon: '🎨', category: '创作', risk: 'low' },
  'video.generate': { summary: 'AI 生成短视频（直接发回给用户）', icon: '🎬', category: '创作', risk: 'low' },
  'speech.generate': { summary: '文字转语音（直接发回给用户）', icon: '🔊', category: '创作', risk: 'low' },
  state: { summary: '心情状态机（触发事件 / 设置 / 查看）', icon: '😺', category: '状态', risk: 'low' },
  user_context: { summary: '主人状态（位置 / 活动 / 可打扰）', icon: '📍', category: '状态', risk: 'low' },
  'schedule.add': { summary: '添加日程（带提醒与完成确认）', icon: '📅', category: '自动化', risk: 'low' },
  'schedule.list': { summary: '查看日程', icon: '📅', category: '自动化', risk: 'low' },
  'schedule.update': { summary: '修改 / 完成 / 取消日程', icon: '📅', category: '自动化', risk: 'low' },
  'schedule.delete': { summary: '删除日程', icon: '📅', category: '自动化', risk: 'low' },
  'self.status': { summary: '查看北极星自身状态', icon: '♻️', category: '系统', risk: 'low' },
  'self.check': { summary: '检查 git 远端更新（只读）', icon: '♻️', category: '系统', risk: 'low' },
  'self.list': { summary: '查看北极星项目源码目录', icon: '♻️', category: '系统', risk: 'low' },
  'self.read': { summary: '读取北极星项目源码文件', icon: '♻️', category: '系统', risk: 'low' },
  'self.write': { summary: '改写北极星项目源码文件', icon: '♻️', category: '系统', risk: 'medium' },
  'self.update': { summary: '部署 / 回滚北极星', icon: '♻️', category: '系统', risk: 'high' },
  _meta: { summary: '工具管理：用户工具与外接工具', icon: '🧩', category: '系统', risk: 'medium' },
  'subagent.dispatch': { summary: '把代码修改任务派给子代理（云端 OpenAI 兼容模型）', icon: '🤖', category: '系统', risk: 'medium' },
  'subagent.status': { summary: '查看子代理任务状态', icon: '🤖', category: '系统', risk: 'low' },
  'subagent.review': { summary: '验收子代理任务（pass / reject）', icon: '🤖', category: '系统', risk: 'low' },
  'subagent.cancel': { summary: '取消子代理任务', icon: '🤖', category: '系统', risk: 'low' },
  'cron.add': { summary: '创建定时任务', icon: '⏰', category: '自动化', risk: 'low' },
  'cron.list': { summary: '查看定时任务', icon: '⏰', category: '自动化', risk: 'low' },
  'cron.update': { summary: '修改定时任务', icon: '⏰', category: '自动化', risk: 'low' },
  'cron.delete': { summary: '删除定时任务', icon: '⏰', category: '自动化', risk: 'low' },
  'persona.get': { summary: '读取人设', icon: '🎭', category: '设置', risk: 'low' },
  'persona.update': { summary: '修改人设', icon: '🎭', category: '设置', risk: 'low' },
  my_location: { summary: '自动检测主人当前位置', icon: '📍', category: '状态', risk: 'low' },
  restart: { summary: '重启天枢服务（等回合结束后执行）', icon: '🔄', category: '系统', risk: 'medium' },
  admin_request: { summary: '管理员权限远程授权（手机批准后在 PC 上提权执行命令）', icon: '🔐', category: '系统', risk: 'high' },
  echo: { summary: '回显参数（连通性测试）', icon: '🔧', category: '设备', risk: 'low' },
  'sys.info': { summary: '读取设备系统信息', icon: '🔧', category: '设备', risk: 'low' },
  'fs.list': { summary: '列出工作区目录', icon: '📁', category: '文件', risk: 'low' },
  'fs.read': { summary: '读取工作区文本文件', icon: '📁', category: '文件', risk: 'low' },
  'fs.write': { summary: '写入工作区文本文件', icon: '📁', category: '文件', risk: 'medium' },
  'exec.run': { summary: '在工作区执行命令', icon: '🖥️', category: '设备', risk: 'high' },
  'android.app.update': { summary: '让已配对手机下载并安装天权 App 新版本', icon: '📱', category: '手机', risk: 'medium' },
  weather_query: { summary: '查询指定地点的实时天气和未来几天预报', icon: '🌤️', category: '信息', risk: 'low' },
  amap: {
    summary: '高德地图：附近搜索、路线规划、实时路况、天气',
    icon: '🗺️',
    category: '出行',
    risk: 'low',
    configFields: [
      { key: 'key', label: '高德 Web 服务 Key', secret: true, placeholder: 'lbs.amap.com 申请（服务平台选 Web服务）' },
      { key: 'privateKey', label: '数字签名私钥（可选）', secret: true, placeholder: '开启了数字签名时填写' },
    ],
  },
  cn_calendar: { summary: '查中国法定节假日和调休', icon: '📅', category: '信息', risk: 'low' },
  festival_query: { summary: '查询节日和纪念日（各国公共假日 + 国际节日）', icon: '🎉', category: '信息', risk: 'low' },
  'notes.add': { summary: '记待办 / 笔记 / 日程文本', icon: '📝', category: '效率', risk: 'low' },
  'notes.read': { summary: '查看待办 / 笔记 / 日程文本', icon: '📝', category: '效率', risk: 'low' },
  'notes.task_done': { summary: '把待办标记为已完成', icon: '📝', category: '效率', risk: 'low' },
  file_builder: { summary: '生成文件（txt/md/docx/xlsx/pdf）并发给用户', icon: '📄', category: '文件', risk: 'low' },
  read_word: { summary: '读取 Word (.docx) 文档内容', icon: '📖', category: '文件', risk: 'low' },
  unzip_file: { summary: '解压 zip/rar/7z 等压缩文件', icon: '🗜️', category: '文件', risk: 'medium' },
  abstract_image: { summary: '抽象沙雕表情包 + 表情库', icon: '🖼️', category: '创作', risk: 'low' },
  image_understand: { summary: '用视觉模型理解图片内容', icon: '👁️', category: '创作', risk: 'low' },
  video_understand: { summary: '抽帧 + 视觉模型理解视频', icon: '🎞️', category: '创作', risk: 'low' },
  email: {
    summary: '读取邮箱：列表、搜索、看正文',
    icon: '📧',
    category: '信息',
    risk: 'medium',
    configFields: [
      { key: 'email', label: '邮箱地址', placeholder: 'name@163.com' },
      { key: 'password', label: 'IMAP 授权码', secret: true, placeholder: '163 邮箱生成授权码' },
      { key: 'imapHost', label: 'IMAP 服务器（可选，默认 imap.163.com）' },
      { key: 'smtpHost', label: 'SMTP 服务器（可选，默认 smtp.163.com）' },
    ],
  },
  ledger: { summary: '记账本：查账、补录、纠错、预算、账单图表', icon: '📒', category: '效率', risk: 'low' },
  screenshot: { summary: '截取屏幕并发给用户（需 PC 执行器在线）', icon: '📸', category: '系统', risk: 'medium' },
  camera: { summary: '用 PC 摄像头拍摄照片并发给用户（仅主人，需 PC 执行器在线）', icon: '📷', category: '系统', risk: 'medium' },
  mouse_control: { summary: '模拟鼠标操作（仅主人，需 PC 执行器在线）', icon: '🖱️', category: '系统', risk: 'high' },
  keyboard_control: { summary: '模拟键盘操作（仅主人，需 PC 执行器在线）', icon: '⌨️', category: '系统', risk: 'high' },
  input_session: { summary: '键鼠快速控制会话（仅主人，需 PC 执行器在线）', icon: '🕹️', category: '系统', risk: 'high' },
  browser_control: { summary: '无感浏览器控制：打开网页/点击/填表/读内容/截图（不弹窗口）', icon: '🌐', category: '系统', risk: 'medium' },
})

function matchesQuery(tool, query) {
  if (!query) return true
  const q = String(query).toLowerCase()
  const haystack = [
    tool.id,
    tool.name,
    tool.summary,
    tool.description,
    tool.class,
    tool.provider,
    tool.source,
    tool.category,
    tool.risk,
    tool.ownerId || '',
    ...(tool.tags || []),
  ].join(' ').toLowerCase()
  return haystack.includes(q)
}

function secretKeys(configFields) {
  return new Set((configFields || []).filter((field) => field.secret).map((field) => field.key))
}

function builtinView(entry, dataDir, userId, role) {
  const meta = BUILTIN_TOOL_META[entry.id] || {}
  const external = entry.provider === 'device'
  const configFields = Array.isArray(meta.configFields) ? meta.configFields : []
  const editable = configFields.length > 0
  return {
    id: entry.id,
    name: entry.id,
    class: 'jarvis',
    kind: 'tool',
    provider: entry.provider,
    summary: meta.summary || String(entry.description || '').slice(0, 60),
    description: entry.description || '',
    icon: meta.icon || (external ? '🔧' : '🧰'),
    category: meta.category || (external ? '设备' : '系统'),
    source: 'system',
    risk: meta.risk || 'low',
    access: entry.access === 'owner' ? 'owner' : 'all',
    accessible: canAccessTool({ access: entry.access }, role),
    enabled: isToolEnabled(dataDir, userId, entry.id, true),
    available: true,
    configurable: editable,
    configEditable: editable,
    configScope: 'user',
    manageable: false,
    ownerId: null,
    tags: [],
    configFields,
  }
}

function userToolView(def, dataDir, userId, role) {
  return {
    id: def.id,
    name: def.name,
    class: 'jarvis',
    kind: 'tool',
    provider: 'local-mcp',
    summary: def.summary || String(def.description || '').slice(0, 60),
    description: def.description,
    icon: def.icon || '🧩',
    category: def.category || '我的工具',
    source: 'user',
    risk: def.risk || 'low',
    access: def.access === 'owner' ? 'owner' : 'all',
    accessible: canAccessTool(def, role),
    enabled: def.enabled !== false && isToolEnabled(dataDir, userId, def.id, true),
    available: true,
    configurable: true,
    configEditable: true,
    configScope: 'user',
    manageable: false,
    ownerId: def.ownerId || null,
    tags: def.tags || [],
    configFields: def.configFields || [],
    version: def.version || '',
    createdAt: def.createdAt || null,
    updatedAt: def.updatedAt || null,
  }
}

function externalToolView(def, dataDir, userId, role) {
  const canManage = isOwnerOrMaintainer(role)
  return {
    id: def.id,
    name: def.name,
    class: 'external',
    kind: 'tool',
    provider: def.provider,
    summary: def.summary || String(def.description || '').slice(0, 60),
    description: def.description,
    icon: def.icon || '🔌',
    category: def.category || '外接',
    source: 'external',
    risk: def.risk || 'low',
    access: 'all',
    accessible: true,
    enabled: isToolEnabled(dataDir, userId, def.id, def.enabledByDefault === true),
    available: def.available !== false,
    configurable: canManage,
    configEditable: canManage,
    configScope: 'global',
    manageable: canManage,
    ownerId: null,
    tags: def.tags || [],
    configFields: def.configFields || [],
  }
}

function catalogItems({ dataDir, tools, userId, role = 'user' }) {
  const system = (typeof tools?.catalogEntries === 'function' ? tools.catalogEntries() : [])
    .map((entry) => builtinView(entry, dataDir, userId, role))
  const user = listUserToolManifests(dataDir).map((manifest) => userToolView(userToolToDefinition(manifest), dataDir, userId, role))
  const external = listExternalToolDefinitions(dataDir).map((def) => externalToolView(def, dataDir, userId, role))
  return [...system, ...user, ...external]
}

export function listCatalog({ dataDir, tools, userId, role = 'user', query = '' }) {
  return catalogItems({ dataDir, tools, userId, role })
    .filter((tool) => tool.accessible)
    .filter((tool) => matchesQuery(tool, query))
    .sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
      if (a.available !== b.available) return a.available ? -1 : 1
      return String(a.name).localeCompare(String(b.name), 'zh-CN')
    })
}

export function getCatalogTool({ dataDir, tools, userId, role = 'user', id }) {
  const base = listCatalog({ dataDir, tools, userId, role, query: '' }).find((tool) => tool.id === id)
  if (!base) return null
  const secretSet = secretKeys(base.configFields)
  let config = {}
  const hasSecrets = {}
  if (base.class === 'external') {
    const def = listExternalToolDefinitions(dataDir).find((item) => item.id === id)
    const rawConfig = def?.config && typeof def.config === 'object' ? def.config : {}
    if (isOwnerOrMaintainer(role)) {
      for (const [key, value] of Object.entries(rawConfig)) {
        if (!secretSet.has(key)) config[key] = value
      }
    }
    for (const key of secretSet) hasSecrets[key] = typeof rawConfig[key] === 'string' && rawConfig[key].length > 0
  } else {
    const rawConfig = getToolConfig(dataDir, userId, id)
    for (const [key, value] of Object.entries(rawConfig)) {
      if (!secretSet.has(key)) config[key] = value
    }
    for (const key of secretSet) hasSecrets[key] = hasToolSecret(dataDir, userId, id, key)
  }
  return { ...base, config, hasSecrets }
}

/** 设置页保存：启停（所有工具）；配置/密钥（非外接的用户工具，按用户存）。 */
export function updateCatalogTool({ dataDir, tools, userId, role = 'user', id, body = {} }) {
  const base = listCatalog({ dataDir, tools, userId, role, query: '' }).find((tool) => tool.id === id)
  if (!base) throw Object.assign(new Error('工具不存在'), { status: 404 })
  if (body.enabled !== undefined && base.available === false) {
    throw Object.assign(new Error('该工具待接入，暂不可启用'), { status: 400 })
  }
  if (base.class === 'external' && (body.config !== undefined || body.secrets !== undefined)) {
    throw Object.assign(new Error('外接工具配置由主人通过 _meta 统一管理'), { status: 403 })
  }
  if (body.enabled !== undefined) setToolEnabled(dataDir, userId, id, !!body.enabled)
  if (base.class !== 'external') {
    if (body.config && typeof body.config === 'object' && !Array.isArray(body.config)) {
      const next = {}
      const fields = base.configFields || []
      const secretSet = secretKeys(fields)
      const currentConfig = getToolConfig(dataDir, userId, id)
      for (const field of fields) {
        if (secretSet.has(field.key)) continue
        if (body.config[field.key] !== undefined) next[field.key] = String(body.config[field.key])
        else if (currentConfig[field.key] !== undefined) next[field.key] = currentConfig[field.key]
      }
      // 没有声明 configFields 的工具也保留提交的普通配置
      if (!fields.length) {
        for (const [key, value] of Object.entries(body.config)) next[key] = String(value)
      }
      setToolConfig(dataDir, userId, id, next)
    }
    if (body.secrets && typeof body.secrets === 'object' && !Array.isArray(body.secrets)) {
      for (const [key, value] of Object.entries(body.secrets)) {
        if (value) setToolSecret(dataDir, userId, id, key, String(value))
      }
    }
  }
  return getCatalogTool({ dataDir, tools, userId, role, id })
}

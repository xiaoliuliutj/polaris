/**
 * 工具注册表
 *
 * 工具分两类：
 *   - local：服务端直接执行（记忆等）
 *   - device：路由到 Tianji/Tianquan 执行
 *
 * 新增工具只在这里登记 schema + handler，不改 Agent 循环。
 */
import { ERROR_CODES, makeError } from '../../packages/shared/errors.mjs'

const DEVICE_PARAM = {
  device: { type: 'string', description: '可选：指定设备 ID；不填则自动路由' },
}

function deviceTool(name, description, properties = {}, required = []) {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      properties: { ...properties, ...DEVICE_PARAM },
      required,
      additionalProperties: true,
    },
    exec: 'device',
  }
}

export const DEVICE_TOOLS = Object.freeze([
  deviceTool('echo', '回显参数，用于连通性测试', {
    text: { type: 'string', description: '要回显的文本' },
  }),
  deviceTool('sys.info', '读取设备系统信息（平台/架构/主机名/工作区）'),
  deviceTool('fs.list', '列出工作区目录', {
    path: { type: 'string', description: '相对工作区路径，默认 .' },
  }),
  deviceTool('fs.read', '读取工作区文本文件', {
    path: { type: 'string', description: '相对工作区路径' },
  }, ['path']),
  deviceTool('fs.write', '写入工作区文本文件', {
    path: { type: 'string', description: '相对工作区路径' },
    content: { type: 'string', description: '文件内容' },
    expectedHash: { type: 'string', description: '可选：乐观锁哈希' },
  }, ['path', 'content']),
  deviceTool('exec.run', '在工作区执行命令并等待结果（有超时与输出上限）', {
    cmd: { type: 'string', description: '命令' },
    cwd: { type: 'string', description: '相对工作区目录' },
    timeoutMs: { type: 'number', description: '超时毫秒，默认 120000' },
  }, ['cmd']),
])

export class ToolRegistry {
  constructor({ devices, memory, files, config }) {
    this.devices = devices
    this.memory = memory
    this.files = files
    this.config = config
    this.local = new Map()
    this._registerLocalTools()
  }

  _registerLocalTools() {
    this.local.set('memory.add', {
      name: 'memory.add',
      description: '写入一条长期记忆（preference/fact/project_file/schedule）',
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['preference', 'fact', 'project_file', 'schedule', 'session_summary'] },
          content: { type: 'string' },
        },
        required: ['content'],
      },
      exec: 'local',
      handler: async (args, ctx) => {
        const entry = this.memory.add(ctx.userId, {
          type: args.type || 'fact',
          content: args.content,
          source: { sessionId: ctx.sessionId, messageId: ctx.messageId || null },
        })
        return entry || { ok: true }
      },
    })
    this.local.set('memory.list', {
      name: 'memory.list',
      description: '列出长期记忆',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      exec: 'local',
      handler: async (_args, ctx) => ({ items: this.memory.list(ctx.userId) }),
    })
    this.local.set('file.write', {
      name: 'file.write',
      description: '生成一个文本文件并发回给用户（写入 outbox）',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '文件名，例如 note.md' },
          content: { type: 'string', description: '文件内容' },
        },
        required: ['name', 'content'],
      },
      exec: 'local',
      handler: async (args, ctx) => {
        if (!this.files) throw makeError(ERROR_CODES.TOOL_NOT_FOUND, '文件通道未启用')
        const entry = this.files.saveOutbound(ctx.userId, {
          name: args.name || 'note.txt',
          buffer: Buffer.from(String(args.content ?? ''), 'utf8'),
        })
        return { fileId: entry.id, name: entry.name, size: entry.size, mime: entry.mime }
      },
    })
  }

  schemas() {
    const local = [...this.local.values()].map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }))
    return [...local, ...DEVICE_TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }))]
  }

  hints(userId) {
    const online = this.devices.list(userId)
    const deviceNames = new Set(DEVICE_TOOLS.map((t) => t.name))
    return this.schemas().map((t) => ({
      name: t.name,
      description: `${t.description}${deviceNames.has(t.name) ? `（需设备在线，当前 ${online.length} 台）` : ''}`,
    }))
  }

  async execute(name, args = {}, ctx = {}) {
    if (this.local.has(name)) {
      try {
        const data = await this.local.get(name).handler(args, ctx)
        return { ok: true, data }
      } catch (err) {
        throw err
      }
    }
    if (!DEVICE_TOOLS.some((t) => t.name === name)) {
      throw makeError(ERROR_CODES.TOOL_NOT_FOUND, `未知工具：${name}`, { details: { tool: name } })
    }
    const { device, ...rest } = args || {}
    const timeoutMs = name === 'exec.run'
      ? Math.min(Number(rest.timeoutMs) || 120000, this.config.limits.execTimeoutMs)
      : 15000
    return {
      ok: true,
      data: await this.devices.call(ctx.userId, name, rest, {
        target: device || ctx.defaultDeviceId || null,
        sourceDevice: ctx.sourceDevice || null,
        timeoutMs,
      }),
    }
  }
}

/**
 * 工具注册表
 *
 * 工具分两类：
 *   - local：服务端直接执行（记忆/文件通道/self.*）
 *   - device：路由到 Tianji/Tianquan 执行；天枢本地执行器支持的同名能力本地优先，显式 device 参数才上设备
 *
 * 新增工具只在这里登记 schema + handler，不改 Agent 循环。
 */
import { ERROR_CODES, makeError } from '../../packages/shared/errors.mjs'
import { LOCAL_TOOL_NAMES } from './local-exec.mjs'
import { readAppRelease } from './app-release.mjs'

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
  deviceTool('android.app.update', '让已配对的 Android 手机下载并安装天权 App 新版本：手机先校验 sha256，再拉起系统安装界面确认；服务端需先发布新版本 APK'),
])

export class ToolRegistry {
  constructor({ devices, memory, files, config, selfUpdate = null, localExec = null }) {
    this.devices = devices
    this.memory = memory
    this.files = files
    this.config = config
    this.selfUpdate = selfUpdate
    this.localExec = localExec
    this.local = new Map()
    this._registerLocalTools()
    this._registerSelfTools()
  }

  /** 带内置审批标记的本地工具（未配置 requireApprovalTools 也强制走审批） */
  requiresApproval(name) {
    return !!this.local.get(name)?.approval
  }

  _registerSelfTools() {
    const su = this.selfUpdate
    if (!su) return
    const add = (name, description, properties, required, handler, extra = {}) => {
      this.local.set(name, {
        name,
        description,
        inputSchema: {
          type: 'object',
          properties,
          required,
          additionalProperties: true,
        },
        exec: 'local',
        handler,
        ...extra,
      })
    }
    add(
      'self.status',
      '查看北极星自身状态：当前/上一 release、健康检查、git 仓库状态、最近一次自更新结果',
      {},
      [],
      async () => su.status(),
      { ownerOnly: true },
    )
    add(
      'self.check',
      '检查 git 远端是否有比本地更新的提交（只读，不拉取、不修改）',
      { ref: { type: 'string', description: '分支名，默认当前分支' } },
      [],
      async (args) => su.check({ ref: args.ref }),
      { ownerOnly: true },
    )
    add(
      'self.list',
      '列出北极星项目源码目录（只读；.env/config/data/releases/logs 等受限路径不可见）',
      { path: { type: 'string', description: '相对项目根的路径，默认 .' } },
      [],
      async (args) => su.list({ path: args.path }),
      { ownerOnly: true },
    )
    add(
      'self.read',
      '读取北极星项目源码文件（只读，返回内容与 sha256；受限路径拒绝读取）',
      { path: { type: 'string', description: '相对项目根的文件路径' } },
      ['path'],
      async (args) => su.read({ path: args.path }),
      { ownerOnly: true },
    )
    add(
      'self.write',
      '改写北极星项目源码文件（只允许 service/、packages/、web/、docs/；supervisor 与配置属不可变核心）。改完调用 self.update 才会生效',
      {
        path: { type: 'string', description: '相对项目根的文件路径' },
        content: { type: 'string', description: '完整文件内容' },
        expectedHash: { type: 'string', description: '可选：乐观锁，self.read 返回的 sha256' },
      },
      ['path', 'content'],
      async (args, ctx) => su.write({ path: args.path, content: args.content, expectedHash: args.expectedHash, by: ctx.userId || null }),
      { approval: true, ownerOnly: true },
    )
    add(
      'self.update',
      '让北极星自更新生效：action=deploy（默认；mode=local 用当前项目源码重建 release，mode=git 从 git 拉取 ref）或 action=rollback（回滚上一版）。'
        + '由 supervisor 做预检、排空当前回合、重启、健康检查与失败自动回滚；在对话回合中调用时会安排在本轮回复发出后执行',
      {
        action: { type: 'string', enum: ['deploy', 'rollback'], description: '默认 deploy' },
        mode: { type: 'string', enum: ['local', 'git'], description: 'deploy 的来源：local=当前项目源码重建（默认），git=从 git 拉取' },
        ref: { type: 'string', description: 'mode=git 时的分支或标签名；不填默认源码工作区当前分支' },
      },
      [],
      async (args, ctx) => su.requestUpdate({
        action: args.action || 'deploy',
        mode: args.mode || 'local',
        ref: args.ref || '',
        runId: ctx.runId || null,
        by: ctx.userId || null,
      }),
      { approval: true, ownerOnly: true },
    )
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
    const localNames = new Set(this.localExec ? LOCAL_TOOL_NAMES : [])
    return this.schemas().map((t) => {
      let suffix = ''
      if (deviceNames.has(t.name)) {
        suffix = localNames.has(t.name)
          ? `（默认天枢本地执行；需在设备上执行时传 device 参数，当前 ${online.length} 台在线）`
          : `（需设备在线，当前 ${online.length} 台）`
      }
      return { name: t.name, description: `${t.description}${suffix}` }
    })
  }

  async execute(name, args = {}, ctx = {}) {
    if (this.local.has(name)) {
      const def = this.local.get(name)
      if (def.ownerOnly && ctx.role !== 'owner') {
        throw makeError(ERROR_CODES.AUTH_FORBIDDEN, `工具 ${name} 仅 owner 可用`)
      }
      try {
        const data = await def.handler(args, ctx)
        return { ok: true, data }
      } catch (err) {
        throw err
      }
    }
    if (!DEVICE_TOOLS.some((t) => t.name === name)) {
      throw makeError(ERROR_CODES.TOOL_NOT_FOUND, `未知工具：${name}`, { details: { tool: name } })
    }
    const { device, ...rest } = args || {}
    if (name === 'android.app.update') {
      // 安装包信息由服务端的已发布版本决定，模型只需要调用工具本身
      const release = readAppRelease(this.config._dataDir)
      if (!release) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, '服务端还没有发布 App 新版本')
      Object.assign(rest, {
        url: release.url,
        fileName: release.fileName,
        sha256: release.sha256,
        size: release.size,
        version: release.version,
      })
    }
    // local-first：天枢本地能执行就在本机执行；显式传 device 才上设备，本地工作区不可用时回退设备
    if (this.localExec && !device && this.localExec.has(name) && this.localExec.available()) {
      return { ok: true, data: await this.localExec.call(name, rest, ctx) }
    }
    const timeoutMs = name === 'exec.run'
      ? Math.min(Number(rest.timeoutMs) || 120000, this.config.limits.execTimeoutMs)
      : name === 'android.app.update'
        ? Math.min(Number(rest.timeoutMs) || 180000, this.config.limits.execTimeoutMs)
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

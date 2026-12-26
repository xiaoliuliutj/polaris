/**
 * 工具注册表
 *
 * 工具分两类：
 *   - local：服务端直接执行（记忆/文件通道/self.*）
 *   - device：路由到 Tianji/Tianquan 执行；天枢本地执行器支持的同名能力本地优先，显式 device 参数才上设备
 *
 * 新增工具只在这里登记 schema + handler，不改 Agent 循环。
 */
import fs from 'node:fs'
import { ERROR_CODES, makeError } from '../../packages/shared/errors.mjs'
import { LOCAL_TOOL_NAMES } from './local-exec.mjs'
import { readAppRelease } from './app-release.mjs'
import { generateImage, generateVideo, isCapabilityConfigured } from './multimodal.mjs'
import { synthesizeSpeech, isSpeechConfigured } from './speech.mjs'
import { kindOfFile } from './media-type.mjs'

function fileStamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function withExtension(name, ext) {
  const s = String(name || '').trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
  if (!s) return ''
  return s.toLowerCase().endsWith(ext.toLowerCase()) ? s : `${s}${ext}`
}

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
    this._registerMultimodalTools()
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

  /** 把工具生成的媒体存入文件库，并登记到本回合的媒体发送队列（ctx.media） */
  _saveGeneratedMedia(ctx, { kind, fileName, buffer, mime }) {
    if (!this.files) throw makeError(ERROR_CODES.TOOL_NOT_FOUND, '文件通道未启用')
    const userId = ctx?.userId
    if (!userId) throw makeError(ERROR_CODES.AUTH_UNAUTHENTICATED, '缺少用户上下文')
    const entry = typeof this.files.saveGenerated === 'function'
      ? this.files.saveGenerated(userId, { name: fileName, buffer, kind: `generated_${kind}`, mime })
      : this.files.saveInbound(userId, { name: fileName, buffer, kind: `generated_${kind}`, mime })
    const attachment = {
      id: entry.id,
      mediaId: entry.id,
      fileName: entry.name,
      mime: entry.mime || mime || '',
      size: entry.size,
      kind,
    }
    if (Array.isArray(ctx.media)) ctx.media.push(attachment)
    return attachment
  }

  /** 多模态生成工具：AI 给用户发图片 / 语音 / 视频（配置见 config.multimodal 与 config.speech） */
  _registerMultimodalTools() {
    const add = (name, description, properties, required, handler, extra = {}) => {
      this.local.set(name, {
        name,
        description,
        inputSchema: {
          type: 'object',
          properties,
          required,
          additionalProperties: false,
        },
        exec: 'local',
        handler,
        ...extra,
      })
    }

    add(
      'image.generate',
      'AI 图像生成 / 图生图：按文字描述生成图片（默认阿里云百炼 qwen-image-3.0）；可选传 imageId 引用用户发来的图片做参考图编辑。生成成功后图片会直接作为图片消息发给用户，不需要再调用 file.write。',
      {
        prompt: { type: 'string', description: '画面描述：主体、动作、场景、风格、配色、构图；图里要出现的文字直接写出来（最长 1000 字）' },
        size: { type: 'string', description: '可选：尺寸 宽x高，如 1024x1024、1280x720、1024x1536；默认 1024x1024' },
        imageId: { type: 'string', description: '可选：参考图文件 ID（用户发来图片时说明里的「文件ID」），用于图生图 / 按图编辑' },
        model: { type: 'string', description: '可选：模型名，默认按配置（qwen-image-3.0）' },
        fileName: { type: 'string', description: '可选：发送给用户的文件名' },
      },
      ['prompt'],
      async (args, ctx) => {
        if (!isCapabilityConfigured(this.config, 'imageGeneration')) {
          throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, '服务端未配置图片生成能力，无法生成图片')
        }
        const prompt = String(args.prompt ?? '').trim()
        if (!prompt) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, 'prompt 不能为空')
        if ([...prompt].length > 1000) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, 'prompt 最长 1000 字')
        let imageBuffer = null
        let imageMime = 'image/png'
        if (args.imageId) {
          const ref = this.files?.get(ctx.userId, String(args.imageId))
          if (!ref) throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, `找不到参考图文件：${args.imageId}`)
          if (kindOfFile(ref.mime, ref.name) !== 'image') {
            throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, 'imageId 对应的文件不是图片')
          }
          try {
            imageBuffer = fs.readFileSync(ref.path)
            imageMime = ref.mime || 'image/png'
          } catch {
            throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, '参考图读取失败')
          }
        }
        let result
        try {
          result = await generateImage(this.config, { prompt, size: args.size, model: args.model, imageBuffer, imageMime })
        } catch (err) {
          throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, `图片生成失败：${err.message || err}`)
        }
        const fileName = withExtension(args.fileName, '.png') || `图片_${fileStamp()}.png`
        const att = this._saveGeneratedMedia(ctx, { kind: 'image', fileName, buffer: result.buffer, mime: result.mimeType || 'image/png' })
        return {
          fileId: att.id,
          mediaId: att.mediaId,
          fileName: att.fileName,
          mime: att.mime,
          size: att.size,
          kind: 'image',
          mode: imageBuffer ? 'edit' : 'generate',
          model: result.model,
          note: '图片已生成并直接发给用户（会话里会出现图片消息），不需要再调用 file.write。',
        }
      },
      { ownerOnly: true },
    )

    add(
      'video.generate',
      'AI 视频生成：调用阿里云百炼 Wan 3.0（wan3.0-video）按文字描述生成短视频（最长 30 秒，可带 AI 音轨，默认 720P / 5 秒 / 自适应比例）。异步生成通常要 30 秒到几分钟，完成后 MP4 会直接作为视频消息发给用户，不需要再调用 file.write。',
      {
        prompt: { type: 'string', description: '视频描述：主体、动作、场景、镜头运动、风格（最长 5000 字）' },
        duration: { type: 'integer', description: '可选：时长（秒），2-30，默认 5' },
        resolution: { type: 'string', enum: ['480P', '720P', '1080P'], description: '可选：分辨率，默认 720P' },
        ratio: { type: 'string', enum: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'], description: '可选：画面比例，默认 adaptive' },
        audio: { type: 'boolean', description: '可选：是否生成 AI 音轨，默认 true' },
        seed: { type: 'integer', description: '可选：随机种子' },
        model: { type: 'string', description: '可选：模型名，默认按配置（wan3.0-video）' },
        waitSeconds: { type: 'integer', description: '可选：最长等待秒数，默认 420' },
        fileName: { type: 'string', description: '可选：发送给用户的文件名' },
      },
      ['prompt'],
      async (args, ctx) => {
        if (!isCapabilityConfigured(this.config, 'videoGeneration')) {
          throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, '服务端未配置视频生成能力，无法生成视频')
        }
        const prompt = String(args.prompt ?? '').trim()
        if (!prompt) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, 'prompt 不能为空')
        if ([...prompt].length > 5000) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, 'prompt 最长 5000 字')
        let duration
        if (args.duration !== undefined && args.duration !== null && args.duration !== '') {
          duration = Number(args.duration)
          if (!Number.isInteger(duration) || duration < 2 || duration > 30) {
            throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, 'duration 需为 2-30 的整数秒')
          }
        }
        const waitSeconds = Math.max(10, Math.min(1800, Number(args.waitSeconds) || 420))
        const pollIntervalMs = Number(this.config?.multimodal?.videoGeneration?.pollIntervalMs) || 5000
        let result
        try {
          result = await generateVideo(this.config, {
            prompt,
            model: args.model,
            duration,
            resolution: args.resolution,
            ratio: args.ratio,
            audio: args.audio,
            seed: args.seed,
            pollIntervalMs,
            timeoutMs: waitSeconds * 1000,
          })
        } catch (err) {
          throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, `视频生成失败：${err.message || err}`)
        }
        const fileName = withExtension(args.fileName, '.mp4') || `视频_${fileStamp()}.mp4`
        const att = this._saveGeneratedMedia(ctx, { kind: 'video', fileName, buffer: result.buffer, mime: result.mimeType || 'video/mp4' })
        return {
          fileId: att.id,
          mediaId: att.mediaId,
          fileName: att.fileName,
          mime: att.mime,
          size: att.size,
          kind: 'video',
          model: result.model,
          taskId: result.taskId,
          duration: result.duration,
          note: '视频已生成并直接发给用户（会话里会出现视频消息），不需要再调用 file.write。',
        }
      },
    )

    add(
      'speech.generate',
      '语音生成（文字转语音）：把文字合成为语音（主人复刻音色，阿里云百炼 qwen-audio-3.1-tts-plus），生成成功后作为可播放的语音消息直接发给用户，不需要再调用 file.write。',
      {
        text: { type: 'string', description: '要朗读的文字（最多约 1024 字，超长会截断）' },
        voice: { type: 'string', description: '可选：音色名，默认按配置' },
        model: { type: 'string', description: '可选：模型名，默认按配置' },
        fileName: { type: 'string', description: '可选：发送给用户的文件名' },
      },
      ['text'],
      async (args, ctx) => {
        if (!isSpeechConfigured(this.config)) {
          throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, '服务端未配置语音生成能力，无法生成语音')
        }
        const text = String(args.text ?? '').trim()
        if (!text) throw makeError(ERROR_CODES.PROTOCOL_BAD_REQUEST, 'text 不能为空')
        let result
        try {
          result = await synthesizeSpeech(this.config, text, { voice: args.voice, model: args.model })
        } catch (err) {
          throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, `语音生成失败：${err.message || err}`)
        }
        const ext = result.format === 'mp3' ? '.mp3' : '.wav'
        const fileName = withExtension(args.fileName, ext) || `语音_${fileStamp()}${ext}`
        const att = this._saveGeneratedMedia(ctx, { kind: 'audio', fileName, buffer: result.buffer, mime: result.mimeType || 'audio/wav' })
        return {
          fileId: att.id,
          mediaId: att.mediaId,
          fileName: att.fileName,
          mime: att.mime,
          size: att.size,
          kind: 'audio',
          model: result.model,
          note: '语音已生成并直接发给用户（会话里会出现可播放的语音条），不需要再调用 file.write。',
        }
      },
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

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
import { stateEvent, stateSet, stateStatus, reloadStateDefinition } from './state.mjs'
import { ACTIVITY_KEYS, ACTIVITY_TEXT, formatUserContextLine, updateUserContext } from './user-context.mjs'
import { formatScheduleLine, formatDateTime, formatAdvance } from './schedule-store.mjs'
import { isOwnerOrMaintainer } from './tool-definition.mjs'
import {
  listUserToolManifests,
  findUserTool,
  userToolToDefinition,
  createUserTool,
  updateUserTool,
  deleteUserTool,
  toggleUserTool,
} from './user-tools.mjs'
import {
  listExternalToolDefinitions,
  getExternalToolDefinition,
  createExternalTool,
  updateExternalTool,
  deleteExternalTool,
} from './external-tools.mjs'
import { getToolProvider } from './tool-providers/index.mjs'
import { isToolEnabled, getToolConfig, getToolSecrets } from './tool-settings.mjs'

function parseContextUntil(value) {
  if (!value) return undefined
  const t = new Date(String(value).trim().replace(' ', 'T')).getTime()
  if (!Number.isFinite(t)) return undefined
  return new Date(t).toISOString()
}

function hasContextValue(v) {
  return v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '')
}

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
  constructor({ devices, memory, files, config, selfUpdate = null, localExec = null, dataDir = null, scheduleStore = null }) {
    this.devices = devices
    this.memory = memory
    this.files = files
    this.config = config
    this.selfUpdate = selfUpdate
    this.localExec = localExec
    this.dataDir = dataDir || config?._dataDir || ''
    this.scheduleStore = scheduleStore
    this.local = new Map()
    this._registerLocalTools()
    this._registerSelfTools()
    this._registerMultimodalTools()
    this._registerStateTools()
    this._registerMetaTools()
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

  /** 心情状态机 / 主人状态 / 日程 工具 */
  _registerStateTools() {
    const add = (name, description, properties, required, handler) => {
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
      })
    }
    const fail = (err) => makeError(ERROR_CODES.TOOL_EXEC_FAILED, err?.message || String(err))

    add(
      'state',
      '心情状态机：action=event 按事件表触发状态变化；set 直接设置属性（mood/energy/affection）；get 查看当前状态；reload 重新加载 state-machine.json 定义。'
        + '常用事件：praise 被夸/感谢、care 关心、apologize 道歉/哄、headpat 摸头、gift 投喂/礼物、fun_chat 有趣话题/陪玩、promise_kept 兑现承诺、scold 被凶、command 命令式催促、tail_grab 抓尾巴、tease 被逗、boring 反复无聊问题、dirty 嫌脏、jealous 吃醋、wronged 被冤枉、broken_promise 违诺、ignored 被冷落、night_interrupt 夜间打断、wake_for_work 睡眠时段被叫起来干活（切为醒着并撤销打断计罚）、sleep_again 干完活回到回笼觉。'
        + '本轮有明确情绪事件时调用一次 event；普通任务不用调用。睡眠时段收到工作事务：先 event=wake_for_work 再干活，干完 event=sleep_again；闲聊/玩耍则不用切醒着。',
      {
        action: { type: 'string', enum: ['event', 'set', 'get', 'reload'], description: '要执行的操作' },
        name: { type: 'string', description: 'event 专用：事件名，例如 praise' },
        attr: { type: 'string', enum: ['mood', 'energy', 'affection'], description: 'set 专用：属性名' },
        value: { type: 'number', description: 'set 专用：新数值' },
        reason: { type: 'string', description: 'event/set 的简短原因或说明（最多 200 字）' },
      },
      ['action'],
      async (args, ctx) => {
        if (!this.dataDir) throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, '状态存储未启用')
        try {
          const action = String(args.action || 'get')
          if (action === 'event') {
            if (!args.name) throw new Error('action=event 需要 name')
            return stateEvent(this.dataDir, ctx.userId, String(args.name).trim(), { note: args.reason || '' }).text
          }
          if (action === 'set') {
            if (!args.attr) throw new Error('action=set 需要 attr')
            if (args.value === undefined || args.value === null) throw new Error('action=set 需要 value')
            return stateSet(this.dataDir, ctx.userId, args.attr, args.value, { reason: args.reason || '' }).text
          }
          if (action === 'reload') return reloadStateDefinition().text
          return stateStatus(this.dataDir, ctx.userId).text
        } catch (err) {
          throw fail(err)
        }
      },
    )

    add(
      'user_context',
      '查看或更新「主人状态」（主人在哪 + 在做什么 + 能不能打扰）。action=get 查看；action=update 更新：activityKey/activityText 描述主人在干什么，city/district/address/lat/lon 更新位置，note 写备注。'
        + '主人说自己在哪、在做什么（“我在公司”“今天在家”“在加班”“累了”）时调用 update。',
      {
        action: { type: 'string', enum: ['get', 'update'], description: 'get=查看（默认）；update=更新' },
        activityKey: { type: 'string', enum: ACTIVITY_KEYS, description: '活动类型：working 上班 / commuting 通勤 / eating 吃饭 / resting 休息 / leisure 休闲 / sleeping 睡觉 / busy 忙（面试/考试/开会）/ out 外出 / unknown' },
        activityText: { type: 'string', description: '活动描述，如「在公司加班」' },
        activityUntil: { type: 'string', description: '预计持续到什么时候（YYYY-MM-DD HH:mm 或 ISO 8601）' },
        note: { type: 'string', description: '备注（如主人说累了/不舒服）' },
        city: { type: 'string', description: '城市' },
        district: { type: 'string', description: '区县' },
        address: { type: 'string', description: '地址描述' },
        lat: { type: 'number', description: '纬度' },
        lon: { type: 'number', description: '经度' },
        routineMode: { type: 'string', enum: ['work', 'free'], description: '作息模式：work=工作日上班作息；free=休假/不上班（工作日不再默认上班）' },
        sleepStart: { type: 'string', description: '作息：入睡时间 HH:MM（默认 23:30）' },
        sleepEnd: { type: 'string', description: '作息：起床时间 HH:MM（默认 07:00）' },
        workStart: { type: 'string', description: '作息：上班/活动开始时间 HH:MM（默认 09:30）' },
        workEnd: { type: 'string', description: '作息：下班时间 HH:MM（默认 19:00）' },
        lunchStart: { type: 'string', description: '作息：午饭开始 HH:MM（默认 12:00）' },
        lunchEnd: { type: 'string', description: '作息：午饭结束 HH:MM（默认 14:00）' },
        source: { type: 'string', enum: ['user', 'probe'], description: '可选：来源，默认 user（主人说的）；定时探测传 probe' },
      },
      [],
      async (input = {}, ctx) => {
        if (!this.dataDir) throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, '主人状态存储未启用')
        try {
          const args = input || {}
          const hasUpdate = ['activityKey', 'activityText', 'activityUntil', 'note', 'city', 'district', 'address', 'lat', 'lon',
            'routineMode', 'sleepStart', 'sleepEnd', 'workStart', 'workEnd', 'lunchStart', 'lunchEnd'].some((k) => args[k] !== undefined)
          const action = args.action || (hasUpdate ? 'update' : 'get')
          const schedules = this.scheduleStore ? this.scheduleStore.list(ctx.userId, { includeDone: true, includeCancelled: true }) : []
          if (action === 'update') {
            const source = args.source || 'user'
            const patch = {}
            const activity = {}
            if (hasContextValue(args.activityKey)) activity.key = args.activityKey
            if (hasContextValue(args.activityText)) activity.text = args.activityText
            if (hasContextValue(args.activityUntil)) activity.until = parseContextUntil(args.activityUntil)
            if (activity.key && !activity.text) activity.text = ACTIVITY_TEXT[activity.key] || ''
            if (Object.keys(activity).length) patch.activity = { ...activity, source }
            const location = {}
            if (hasContextValue(args.city)) location.city = args.city
            if (hasContextValue(args.district)) location.district = args.district
            if (hasContextValue(args.address)) location.address = args.address
            if (Number.isFinite(args.lat)) location.lat = args.lat
            if (Number.isFinite(args.lon)) location.lon = args.lon
            if (Object.keys(location).length) patch.location = { ...location, source }
            const routine = {}
            if (hasContextValue(args.routineMode)) routine.mode = args.routineMode
            if (hasContextValue(args.sleepStart)) routine.sleepStart = args.sleepStart
            if (hasContextValue(args.sleepEnd)) routine.sleepEnd = args.sleepEnd
            if (hasContextValue(args.workStart)) routine.workStart = args.workStart
            if (hasContextValue(args.workEnd)) routine.workEnd = args.workEnd
            if (hasContextValue(args.lunchStart)) routine.lunchStart = args.lunchStart
            if (hasContextValue(args.lunchEnd)) routine.lunchEnd = args.lunchEnd
            if (Object.keys(routine).length) patch.routine = routine
            if (args.note !== undefined) patch.note = args.note
            if (!Object.keys(patch).length) throw new Error('没有可更新的字段（activityKey/activityText/activityUntil/note/city/district/address/lat/lon/routineMode 至少给一个）')
            updateUserContext(this.dataDir, ctx.userId, patch)
            return `✅ 已更新主人状态\n${formatUserContextLine(this.dataDir, ctx.userId, { schedules })}`
          }
          return formatUserContextLine(this.dataDir, ctx.userId, { schedules }) || '（尚无主人状态）'
        } catch (err) {
          throw fail(err)
        }
      },
    )

    if (this.scheduleStore) {
      add(
        'schedule.add',
        '为当前用户添加日程，并设置提前提醒和完成确认。startAt 用本地时间，例如 2026-11-20 15:00；remindBeforeMinutes 是提前多少分钟，0 表示准时。创建时必须按内容预估预计耗时 estimatedMinutes（如回复邮件 15、改论文 180）；火车到站/航班落地/面试结束/体检结束等硬节点可以直接传 expectedDoneAt。固定时间窗事件（演出/会议/面试/乘车/航班/体检等）传 expectedDoneAt=结束时间并设 autoComplete=true，到结束时间自动完成、不再询问；自己的任务类不要设 autoComplete，用 estimatedMinutes，到预计完成时间后会询问是否完成（最多 3 次）。实在估不出来才用 60 分钟兜底。',
        {
          title: { type: 'string', description: '日程标题' },
          startAt: { type: 'string', description: '日程时间，本地时间字符串或 ISO 8601，例如 2026-11-20 15:00' },
          remindBeforeMinutes: { type: 'integer', description: '提前多少分钟提醒，默认 0；1 天 = 1440' },
          notes: { type: 'string', description: '备注' },
          priority: { type: 'string', enum: ['low', 'normal', 'high'], description: '优先级，默认 normal' },
          estimatedMinutes: { type: 'integer', description: '预计需要多少分钟完成（按内容估；实在估不出来才用 60 兜底）' },
          expectedDoneAt: { type: 'string', description: '预计完成时间（本地时间或 ISO 8601）；知道确切完成时刻时直接传，优先于 estimatedMinutes' },
          autoComplete: { type: 'boolean', description: '固定时间窗事件自动完成：固定开始+固定结束（演出/会议/面试/乘车/航班/体检等）时传 true，同时传 expectedDoneAt=结束时间；自己的任务类不要传' },
        },
        ['title', 'startAt'],
        async (args, ctx) => {
          try {
            const item = this.scheduleStore.create(ctx.userId, {
              title: args.title,
              startAt: args.startAt,
              remindBeforeMinutes: args.remindBeforeMinutes,
              notes: args.notes,
              priority: args.priority,
              estimatedMinutes: args.estimatedMinutes,
              expectedDoneAt: args.expectedDoneAt,
              autoComplete: args.autoComplete,
            })
            return `✅ 已添加日程：${item.title}\n时间：${formatDateTime(item.startAt)}\n提醒：${formatAdvance(item.remindBeforeMinutes)}\n预计完成：${formatDateTime(item.expectedDoneAt)}${item.autoComplete ? '（固定时间窗，到点自动完成）' : `（预计耗时 ${item.estimatedMinutes} 分钟）`}\nid: ${item.id}`
          } catch (err) {
            throw fail(err)
          }
        },
      )

      add(
        'schedule.list',
        '列出当前用户自己还活着的日程。默认只看未完成的未来日程；includePast=true 看历史，includeDone=true 包含已完成，includeCancelled=true 包含已取消。已归档的完成/取消记录不在这里：最近 30 条在长期记忆「日程」区，更早的在日程历史里（用户问起过去的日程时按关键词查长期记忆）。',
        {
          includePast: { type: 'boolean', description: '是否包含已经开始的日程，默认 false' },
          includeDone: { type: 'boolean', description: '是否包含已完成（status=done）的日程，默认 false' },
          includeCancelled: { type: 'boolean', description: '是否包含已取消（status=cancelled）的日程，默认 false' },
        },
        [],
        async (args = {}, ctx) => {
          const includePast = !!args.includePast
          const nowMs = Date.now()
          let items = this.scheduleStore.list(ctx.userId, {
            includeDone: !!args.includeDone,
            includeCancelled: !!args.includeCancelled,
          })
          if (!includePast) items = items.filter((item) => Date.parse(item.startAt) >= nowMs)
          if (!items.length) return '📅 暂无日程'
          return `📅 你的日程（${items.length}）\n\n${items.map((item, i) => formatScheduleLine(item, i)).join('\n\n')}`
        },
      )

      add(
        'schedule.update',
        '修改当前用户自己的日程。修改时间或预计完成时间后会重新等待提醒与确认（按新的预计完成时间重新开始确认链）。只有主人明确确认完成时才能标 done（聊天里说“做完了”→ confirmReply="done"，App 里点完成同理），不能自己推断完成；主人说“没做/还没”→ confirmReply="not_done"；主人说了新的完成时间（如“今晚做”“明天做”）就把 expectedDoneAt 一起改过去。可在 outcome 里记一句结果。',
        {
          id: { type: 'string', description: '日程 id，先用 schedule.list 查看' },
          title: { type: 'string' },
          startAt: { type: 'string', description: '本地时间字符串或 ISO 8601' },
          remindBeforeMinutes: { type: 'integer' },
          notes: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'done', 'cancelled'], description: '日程状态；done=已完成（仅主人确认后），cancelled=已取消，pending=恢复待办' },
          outcome: { type: 'string', description: '完成结果/简短备注（可选，最多 500 字）' },
          priority: { type: 'string', enum: ['low', 'normal', 'high'] },
          estimatedMinutes: { type: 'integer', description: '重新预估耗时（分钟）' },
          expectedDoneAt: { type: 'string', description: '重新指定预计完成时间（本地时间或 ISO 8601）' },
          autoComplete: { type: 'boolean', description: '固定时间窗自动完成：true=到结束时间自动完成不询问；false=恢复普通完成确认' },
          confirmReply: { type: 'string', enum: ['done', 'not_done'], description: '主人对完成确认询问的回答：done=确认完成，not_done=明确说没做完' },
        },
        ['id'],
        async (args, ctx) => {
          try {
            const { id, ...updates } = args || {}
            const item = this.scheduleStore.update(ctx.userId, String(id), updates)
            if (!item) throw new Error(`找不到日程：${id}`)
            return `✅ 已更新日程：${item.title}\n${formatScheduleLine(item)}`
          } catch (err) {
            throw fail(err)
          }
        },
      )

      add(
        'schedule.delete',
        '删除当前用户自己的日程。',
        {
          id: { type: 'string', description: '日程 id，先用 schedule.list 查看' },
        },
        ['id'],
        async (args, ctx) => {
          const item = this.scheduleStore.get(ctx.userId, String(args?.id || ''))
          if (!item) throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, `找不到日程：${args?.id || ''}`)
          this.scheduleStore.delete(ctx.userId, item.id)
          return `✅ 已删除日程：${item.title}`
        },
      )
    }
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

  /** 内置工具目录条目（catalog 用）：本地工具 + 设备工具 */
  catalogEntries() {
    const out = []
    for (const def of this.local.values()) {
      out.push({
        id: def.name,
        name: def.name,
        description: def.description,
        provider: 'builtin',
        access: def.ownerOnly ? 'owner' : 'all',
        approval: !!def.approval,
      })
    }
    for (const def of DEVICE_TOOLS) {
      out.push({
        id: def.name,
        name: def.name,
        description: def.description,
        provider: 'device',
        access: 'all',
        approval: false,
      })
    }
    return out
  }

  /** 每用户启停状态（没有 userId / 存储时按默认值） */
  _enabledForUser(userId, id, fallback = true) {
    if (!userId || !this.dataDir) return fallback
    return isToolEnabled(this.dataDir, userId, id, fallback)
  }

  _userToolsFor({ userId = null, role = 'owner' } = {}) {
    if (!this.dataDir) return []
    return listUserToolManifests(this.dataDir)
      .map((manifest) => userToolToDefinition(manifest))
      .filter((def) => def.enabled !== false)
      .filter((def) => def.access !== 'owner' || isOwnerOrMaintainer(role))
      .filter((def) => this._enabledForUser(userId, def.id, true))
      .sort((a, b) => a.id.localeCompare(b.id))
  }

  _externalToolsFor({ userId = null, role = 'owner' } = {}) {
    if (!this.dataDir) return []
    return listExternalToolDefinitions(this.dataDir)
      .filter((def) => def.available !== false)
      .filter((def) => this._enabledForUser(userId, def.id, def.enabledByDefault === true))
      .sort((a, b) => a.id.localeCompare(b.id))
  }

  /** 模型可见的工具 schema；传 { userId, role } 时按用户启停 + access 过滤 */
  schemas(opts = {}) {
    const { userId = null, role = 'owner' } = opts || {}
    const local = [...this.local.values()]
      .filter((t) => !t.ownerOnly || isOwnerOrMaintainer(role))
      .filter((t) => this._enabledForUser(userId, t.name, true))
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))
    const device = DEVICE_TOOLS
      .filter((t) => this._enabledForUser(userId, t.name, true))
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))
    const user = this._userToolsFor({ userId, role }).map((def) => ({
      name: def.id,
      description: def.description,
      inputSchema: def.inputSchema,
    }))
    const external = this._externalToolsFor({ userId, role }).map((def) => ({
      name: def.id,
      description: def.description,
      inputSchema: def.inputSchema,
    }))
    return [...local, ...device, ...user, ...external]
  }

  hints(userId, role = 'owner') {
    const online = this.devices.list(userId)
    const deviceNames = new Set(DEVICE_TOOLS.map((t) => t.name))
    const localNames = new Set(this.localExec ? LOCAL_TOOL_NAMES : [])
    const androidNativeNames = new Set(this._externalToolsFor({ userId, role })
      .filter((def) => def.provider === 'android-native')
      .map((def) => def.id))
    return this.schemas({ userId, role }).map((t) => {
      let suffix = ''
      if (deviceNames.has(t.name)) {
        suffix = localNames.has(t.name)
          ? `（默认天枢本地执行；需在设备上执行时传 device 参数，当前 ${online.length} 台在线）`
          : `（需设备在线，当前 ${online.length} 台）`
      } else if (androidNativeNames.has(t.name)) {
        suffix = `（手机外接工具，需 Android 设备在线，当前 ${online.length} 台）`
      }
      return { name: t.name, description: `${t.description}${suffix}` }
    })
  }

  async _runProvider(def, args, ctx, providerType) {
    const provider = getToolProvider(providerType)
    if (!provider) {
      throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, `工具 ${def.id} 的 provider 不支持：${providerType}`)
    }
    const timeoutMs = Math.min(
      Number(args?.timeoutMs) || 120000,
      this.config?.limits?.execTimeoutMs || 1800000,
    )
    const callCtx = {
      ...ctx,
      dataDir: this.dataDir,
      devices: this.devices,
      config: this.config,
      timeoutMs,
      toolConfig: this.dataDir && ctx.userId
        ? { ...getToolConfig(this.dataDir, ctx.userId, def.id), ...getToolSecrets(this.dataDir, ctx.userId, def.id) }
        : {},
    }
    try {
      return await provider.execute(def, args, callCtx)
    } catch (err) {
      if (err && err.code) throw err
      throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, `工具 ${def.id} 执行失败：${err?.message || err}`)
    }
  }

  async execute(name, args = {}, ctx = {}) {
    const input = args && typeof args === 'object' ? args : {}
    const userId = ctx.userId || null

    if (this.local.has(name)) {
      const def = this.local.get(name)
      if (def.ownerOnly && !isOwnerOrMaintainer(ctx.role)) {
        throw makeError(ERROR_CODES.AUTH_FORBIDDEN, `工具 ${name} 仅 owner 可用`)
      }
      if (userId && !this._enabledForUser(userId, name, true)) {
        throw makeError(ERROR_CODES.TOOL_DENIED, `工具 ${name} 已停用`)
      }
      return { ok: true, data: await def.handler(input, ctx) }
    }

    if (this.dataDir) {
      // 用户工具（data/tools/<owner>/<name>）：本地 stdio MCP server
      const manifest = findUserTool(this.dataDir, name)
      if (manifest) {
        const def = userToolToDefinition(manifest)
        if (def.access === 'owner' && !isOwnerOrMaintainer(ctx.role)) {
          throw makeError(ERROR_CODES.AUTH_FORBIDDEN, `工具 ${name} 仅 owner 可用`)
        }
        if (manifest.enabled === false) throw makeError(ERROR_CODES.TOOL_DENIED, `工具 ${name} 已停用`)
        if (userId && !this._enabledForUser(userId, name, true)) {
          throw makeError(ERROR_CODES.TOOL_DENIED, `工具 ${name} 已停用`)
        }
        return { ok: true, data: await this._runProvider(def, input, ctx, 'local-mcp') }
      }
      // 外接工具（全局定义）：android-native / mcp / http
      const external = getExternalToolDefinition(this.dataDir, name)
      if (external) {
        if (external.available === false) {
          throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, `工具 ${name} 待接入，暂不可用`)
        }
        if (!this._enabledForUser(userId, name, external.enabledByDefault === true)) {
          throw makeError(ERROR_CODES.TOOL_DENIED, `工具 ${name} 已停用`)
        }
        return { ok: true, data: await this._runProvider(external, input, ctx, external.provider) }
      }
    }

    if (!DEVICE_TOOLS.some((t) => t.name === name)) {
      throw makeError(ERROR_CODES.TOOL_NOT_FOUND, `未知工具：${name}`, { details: { tool: name } })
    }
    if (userId && !this._enabledForUser(userId, name, true)) {
      throw makeError(ERROR_CODES.TOOL_DENIED, `工具 ${name} 已停用`)
    }
    const { device, ...rest } = input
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

  /** 工具管理器（_meta）：用户工具 CRUD + 外接工具管理 */
  _registerMetaTools() {
    const fail = (err) => makeError(ERROR_CODES.TOOL_EXEC_FAILED, err?.message || String(err))
    const template = (name, description) => `import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const server = new McpServer({ name: '${name}', version: '1.0.0' })

server.tool(
  '${name}',
  '${description}',
  {
    // 参数示例：query: z.string().describe('搜索关键词'),
  },
  async (args) => {
    return { content: [{ type: 'text', text: 'TODO: 实现工具逻辑' }] }
  }
)

await server.connect(new StdioServerTransport())
`
    this.local.set('_meta', {
      name: '_meta',
      description: '工具管理器：查看/创建/修改/删除/启停用户工具，以及查看、管理全局外接工具。'
        + '用户工具是一段完整的 stdio MCP server 代码（@modelcontextprotocol/sdk 的 McpServer，结尾 await server.connect(new StdioServerTransport())）；创建后所有用户都能使用，只有创建者或主人/主会话能改删；access=owner 仅主人和主会话可用。'
        + '外接工具全局定义，只有主人/主会话可以增删改（provider：android-native / mcp / http）；普通用户只能在设置里启停。'
        + 'action 取值：list_tools / create_tool / update_tool / delete_tool / toggle_tool / get_tool_template / list_external_tools / create_external_tool / update_external_tool / delete_external_tool。',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'list_tools', 'create_tool', 'update_tool', 'delete_tool', 'toggle_tool', 'get_tool_template',
              'list_external_tools', 'create_external_tool', 'update_external_tool', 'delete_external_tool',
            ],
            description: '要执行的操作',
          },
          name: { type: 'string', description: 'create_tool / update_tool / delete_tool / toggle_tool / get_tool_template 用：工具名称' },
          id: { type: 'string', description: 'create_external_tool / update_external_tool / delete_external_tool 用：外接工具 id' },
          description: { type: 'string', description: '给模型看的能力说明（create_tool / update_tool / create_external_tool / update_external_tool）' },
          summary: { type: 'string', description: '给用户看的一句话简介，10-30 字，用于工具列表展示' },
          code: { type: 'string', description: 'create_tool 必填；update_tool 可选（不传只改描述/简介/访问范围）：完整 MCP server 代码' },
          access: { type: 'string', enum: ['all', 'owner'], description: '访问范围：all=所有用户（默认），owner=仅主人和主会话' },
          enabled: { type: 'boolean', description: 'toggle_tool 必填：true 启用 / false 禁用' },
          provider: { type: 'string', enum: ['android-native', 'mcp', 'http'], description: '外接工具实现方式' },
          icon: { type: 'string', description: '外接工具 emoji 图标' },
          category: { type: 'string', description: '外接工具分类' },
          risk: { type: 'string', enum: ['low', 'medium', 'high'], description: '外接工具风险等级' },
          tags: { type: 'array', items: { type: 'string' }, description: '外接工具标签' },
          available: { type: 'boolean', description: '外接工具是否可用（创建/更新时默认 true；android-native 仅内置已接入工具可为 true）' },
          enabledByDefault: { type: 'boolean', description: '外接工具是否默认对所有用户启用（默认 false）' },
          impl: { type: 'object', description: '外接工具实现参数：mcp → {command,args,env,tool} 或 {url,headers,tool}；http → {url,method,headers,query,body,timeoutMs}；android-native → {deviceTool} 或 {deviceToolMap,defaultAction}' },
          config: { type: 'object', description: '外接工具配置值（含密钥；在 impl 里用 {{config.xxx}} 占位符引用）' },
          configFields: { type: 'array', description: '配置字段定义 [{key,label,secret?,placeholder?}]' },
          inputSchema: { type: 'object', description: '给模型看的参数 JSON Schema（mcp 不传时自动从 MCP server 读取）' },
        },
        required: ['action'],
        additionalProperties: true,
      },
      exec: 'local',
      handler: async (args, ctx) => {
        if (!this.dataDir) throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, '工具存储未启用')
        const action = String(args?.action || '')
        const role = ctx.role || 'user'
        const userId = ctx.userId || ''
        const reservedNames = () => [
          ...this.catalogEntries().map((e) => e.id),
          ...listUserToolManifests(this.dataDir).map((m) => m.name),
        ]
        try {
          if (action === 'list_tools') {
            const entries = this.catalogEntries().filter((e) => e.access !== 'owner' || isOwnerOrMaintainer(role))
            const manifests = listUserToolManifests(this.dataDir).filter((m) => m.access !== 'owner' || isOwnerOrMaintainer(role))
            const lines = []
            for (const e of entries) {
              const flags = [
                e.access === 'owner' ? '仅主人可用' : '',
                userId && !this._enabledForUser(userId, e.id, true) ? '当前用户已停用' : '',
              ].filter(Boolean)
              lines.push(`✅ **${e.id}** [system${flags.length ? `，${flags.join('，')}` : ''}] — ${String(e.description || '').slice(0, 100)}`)
            }
            for (const m of manifests) {
              const flags = [`创建者 ${m.ownerId}`, m.access === 'owner' ? '仅主人可用' : ''].filter(Boolean)
              lines.push(`${m.enabled !== false ? '✅' : '⏸'} **${m.name}** [user，${flags.join('，')}] — ${m.description || ''}`)
            }
            return `共 ${lines.length} 个工具：\n\n${lines.join('\n')}`
          }
          if (action === 'create_tool') {
            if (!args.name) throw new Error('create_tool 需要 name')
            const result = await createUserTool(this.dataDir, {
              ownerId: userId,
              name: args.name,
              description: args.description,
              summary: args.summary,
              code: args.code,
              access: args.access,
              configFields: args.configFields,
            }, { reservedNames: reservedNames() })
            const scopeText = result.manifest.access === 'owner' ? '仅主人和主会话可用' : '所有用户都可以使用'
            return `✅ 工具 "${result.manifest.name}" 已创建（${scopeText}）。\n简介：${result.manifest.summary}\n路径：${result.dir}${result.warning ? `\n⚠️ ${result.warning}` : ''}`
          }
          if (action === 'update_tool') {
            if (!args.name) throw new Error('update_tool 需要 name')
            const result = await updateUserTool(this.dataDir, {
              ownerId: userId,
              role,
              name: args.name,
              code: args.code,
              description: args.description,
              summary: args.summary,
              access: args.access,
              configFields: args.configFields,
            })
            const scopeText = result.manifest.access === 'owner' ? '，仅主人和主会话可用' : ''
            return `✅ 工具 "${args.name}" 已更新到 v${result.manifest.version}${scopeText}。${result.warning ? `\n⚠️ ${result.warning}` : ''}`
          }
          if (action === 'delete_tool') {
            if (!args.name) throw new Error('delete_tool 需要 name')
            deleteUserTool(this.dataDir, { ownerId: userId, role, name: args.name })
            return `✅ 工具 "${args.name}" 已删除。`
          }
          if (action === 'toggle_tool') {
            if (!args.name) throw new Error('toggle_tool 需要 name')
            if (args.enabled === undefined) throw new Error('toggle_tool 需要 enabled')
            toggleUserTool(this.dataDir, { ownerId: userId, role, name: args.name, enabled: !!args.enabled })
            return `${args.enabled ? '✅ 已启用' : '⏸ 已禁用'}工具 "${args.name}"。`
          }
          if (action === 'get_tool_template') {
            const name = String(args.name || 'my_tool').trim()
            return template(name, String(args.description || '工具描述').replace(/\s+/g, ' '))
          }
          if (action === 'list_external_tools') {
            const list = listExternalToolDefinitions(this.dataDir)
            if (!list.length) return '当前没有外接工具。'
            const lines = list.map((t) => {
              const enabled = isToolEnabled(this.dataDir, userId, t.id, t.enabledByDefault === true)
              return `- **${t.id}** ${t.name} [${t.provider}] ${t.available !== false ? '可用' : '待接入'} · 当前用户${enabled ? '已启用' : '未启用'} — ${t.summary || t.description || ''}`
            })
            return `共 ${list.length} 个外接工具：\n\n${lines.join('\n')}`
          }
          if (action === 'create_external_tool') {
            const { action: _action, ...input } = args
            const def = await createExternalTool(this.dataDir, input, { role, reservedNames: reservedNames() })
            return `✅ 外接工具 "${def.id}" 已创建（${def.provider}${def.available !== false ? '，可用' : '，待接入'}）。`
          }
          if (action === 'update_external_tool') {
            if (!args.id) throw new Error('update_external_tool 需要 id')
            const { action: _action, id, ...patch } = args
            const def = await updateExternalTool(this.dataDir, id, patch, { role })
            return `✅ 外接工具 "${def.id}" 已更新（${def.provider}${def.available !== false ? '，可用' : '，待接入'}）。`
          }
          if (action === 'delete_external_tool') {
            if (!args.id) throw new Error('delete_external_tool 需要 id')
            deleteExternalTool(this.dataDir, args.id, { role })
            return `✅ 外接工具 "${args.id}" 已删除。`
          }
          throw new Error(`未知 action：${action || '（空）'}`)
        } catch (err) {
          throw fail(err)
        }
      },
    })
  }
}

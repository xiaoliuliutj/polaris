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
import http from 'node:http'
import path from 'node:path'
import { ERROR_CODES, makeError } from '../../packages/shared/errors.mjs'
import { LOCAL_TOOL_NAMES } from './local-exec.mjs'
import { readAppRelease } from './app-release.mjs'
import { generateImage, generateVideo, isCapabilityConfigured, understandImage } from './multimodal.mjs'
import { synthesizeSpeech, isSpeechConfigured } from './speech.mjs'
import { kindOfFile, mimeOfName } from './media-type.mjs'
import { userDir, personaFile } from './paths.mjs'
import { queryWeather } from './weather.mjs'
import { queryCnCalendar, queryFestival } from './calendar.mjs'
import { notesAdd, notesRead, notesTaskDone } from './notes.mjs'
import { handleAmap } from './amap.mjs'
import { handleAbstractImage } from './abstract-image.mjs'
import { stateEvent, stateSet, stateStatus, reloadStateDefinition } from './state.mjs'
import { ACTIVITY_KEYS, ACTIVITY_TEXT, formatUserContextLine, readUserContext, updateUserContext } from './user-context.mjs'
import { formatScheduleLine, formatDateTime, formatAdvance } from './schedule-store.mjs'
import { normalizeSchedule } from './cron-store.mjs'
import { parseLocalDateTime } from './tz.mjs'
import { isOwnerOrMaintainer } from './tool-definition.mjs'
import { readAutoEvolveToggle, setAutoEvolveToggle } from './auto-evolve-toggle.mjs'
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

function deviceTool(name, description, properties = {}, required = [], options = {}) {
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
    ...(options.ownerOnly ? { ownerOnly: true } : {}),
  }
}

export const DEVICE_TOOLS = Object.freeze([
  deviceTool('echo', '回显参数，用于连通性测试', {
    text: { type: 'string', description: '要回显的文本' },
  }),
  deviceTool('sys.info', '读取设备系统信息（平台/架构/主机名/工作区）'),
  deviceTool('fs.list', '列出目录（默认在工作区；相对路径相对默认工作区，也可传绝对路径访问其他目录）', {
    path: { type: 'string', description: '路径：相对默认工作区，或绝对路径；默认 .' },
  }),
  deviceTool('fs.read', '读取文本文件（相对默认工作区，也可传绝对路径）', {
    path: { type: 'string', description: '路径：相对默认工作区，或绝对路径' },
  }, ['path']),
  deviceTool('fs.write', '写入文本文件（相对默认工作区，也可传绝对路径）', {
    path: { type: 'string', description: '路径：相对默认工作区，或绝对路径' },
    content: { type: 'string', description: '文件内容' },
    encoding: { type: 'string', enum: ['utf8', 'base64'], description: '内容编码，默认 utf8' },
    expectedHash: { type: 'string', description: '可选：乐观锁哈希' },
  }, ['path', 'content']),
  deviceTool('exec.run', '执行命令并等待结果（默认在默认工作区运行；cwd 可传绝对路径；有超时与输出上限）', {
    cmd: { type: 'string', description: '命令' },
    cwd: { type: 'string', description: '工作目录：相对默认工作区，或绝对路径' },
    timeoutMs: { type: 'number', description: '超时毫秒，默认 120000' },
  }, ['cmd']),
  deviceTool('android.app.update', '让已配对的 Android 手机下载并安装天权 App 新版本：手机先校验 sha256，再拉起系统安装界面确认；服务端需先发布新版本 APK'),
  deviceTool('screenshot', '截取电脑屏幕（全屏 / 区域 / 按窗口标题模糊匹配），保存为图片直接发给用户（需天玑 PC 执行器在线）。返回 fileId 可用于 image_understand 查看截图内容。', {
    mode: { type: 'string', enum: ['screen', 'region', 'window'], description: '截图模式：screen 全屏（默认）/ region 区域 / window 窗口' },
    x: { type: 'number', description: 'region 模式：左上角 X 坐标' },
    y: { type: 'number', description: 'region 模式：左上角 Y 坐标' },
    width: { type: 'number', description: 'region 模式：宽度（像素）' },
    height: { type: 'number', description: 'region 模式：高度（像素）' },
    window: { type: 'string', description: 'window 模式：窗口标题关键词（模糊匹配）' },
    bringToFront: { type: 'boolean', description: 'window 模式：截图前是否把窗口切到前台，默认 true' },
    sendToUser: { type: 'boolean', description: '是否直接发给用户（默认 true）' },
    fileName: { type: 'string', description: '可选：发送给用户的文件名' },
  }, [], { ownerOnly: true }),
  deviceTool('camera', '拍摄一张 JPEG 照片并保存；默认发送给主人。仅主人可用。', {
    cameraName: { type: 'string', description: 'DirectShow 摄像头设备名，默认 1080P USB Camera' },
    sendToUser: { type: 'boolean', description: '是否发送图片给主人，默认 true' },
    fileName: { type: 'string', description: '可选图片文件名，自动使用 .jpg 扩展名' },
  }, [], { ownerOnly: true }),
  deviceTool('mouse_control', '模拟鼠标操作（仅主人）：position 读取当前位置 / move 移动 / click 点击（可双击）/ scroll 滚轮 / drag 拖拽；坐标是物理屏幕像素。操作电脑前先确认目标窗口。', {
    action: { type: 'string', enum: ['position', 'move', 'click', 'scroll', 'drag'], description: '操作类型' },
    x: { type: 'number', description: 'move/click/drag：X 坐标' },
    y: { type: 'number', description: 'move/click/drag：Y 坐标' },
    button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'click/drag：鼠标键，默认 left' },
    double: { type: 'boolean', description: 'click：是否双击' },
    direction: { type: 'string', enum: ['up', 'down'], description: 'scroll：滚动方向，默认 up' },
    amount: { type: 'integer', description: 'scroll：滚动格数，默认 3' },
    toX: { type: 'number', description: 'drag：终点 X 坐标' },
    toY: { type: 'number', description: 'drag：终点 Y 坐标' },
    window: { type: 'string', description: '可选：操作前先把标题匹配的窗口切到前台' },
  }, ['action'], { ownerOnly: true }),
  deviceTool('keyboard_control', '模拟键盘操作（仅主人）：type 输入文本（支持中文）/ press 按组合键（如 ctrl+c、enter、alt+tab，可重复）；可先聚焦指定窗口。', {
    action: { type: 'string', enum: ['type', 'press'], description: '操作类型' },
    text: { type: 'string', description: 'type：要输入的文本（最多 4000 字）' },
    keys: { type: 'string', description: 'press：组合键，例如 ctrl+c、ctrl+shift+s、enter、f5、alt+tab' },
    repeat: { type: 'integer', description: 'press：重复次数，默认 1' },
    intervalMs: { type: 'integer', description: 'press：每次重复的间隔毫秒数' },
    window: { type: 'string', description: '可选：操作前先把标题匹配的窗口切到前台' },
  }, ['action'], { ownerOnly: true }),
  deviceTool('input_session', '键鼠控制会话（仅主人）：start 进入快速控制模式（后续键鼠操作毫秒级）；stop 结束；status 查询。', {
    action: { type: 'string', enum: ['start', 'stop', 'status'], description: 'start / stop / status' },
  }, ['action'], { ownerOnly: true }),
  deviceTool('browser_control', '无感浏览器控制（Playwright 无头浏览器，不弹窗口、不抢键鼠；网页操作优先用它，需天玑 PC 执行器在线）。action：open(url)；click(selector/text/role+name)；fill(selector+value)；type(text)；press(key)；text/html/title/url；eval(code)；wait(selector 或 ms)；shot(path/full，截图会直接发给用户)；tabs；newtab(url)；close。', {
    action: { type: 'string', enum: ['open', 'click', 'fill', 'type', 'press', 'text', 'html', 'title', 'url', 'shot', 'eval', 'wait', 'tabs', 'newtab', 'close'], description: '操作类型' },
    url: { type: 'string', description: 'open/newtab 的目标网址' },
    selector: { type: 'string', description: 'click/fill/wait 的 CSS 选择器' },
    text: { type: 'string', description: 'click 按可见文字匹配；type 要输入的文字' },
    role: { type: 'string', description: 'click 的 ARIA role（配合 name）' },
    name: { type: 'string', description: 'click getByRole 的可访问名称' },
    value: { type: 'string', description: 'fill 填写的内容' },
    key: { type: 'string', description: 'press 按键，如 Enter / Control+A' },
    code: { type: 'string', description: 'eval 在页面执行的 JS' },
    path: { type: 'string', description: 'shot 截图保存路径（可选）' },
    full: { type: 'boolean', description: 'shot 是否整页截图' },
    ms: { type: 'number', description: 'wait 等待毫秒数' },
    timeout: { type: 'number', description: '超时毫秒数' },
    delay: { type: 'number', description: 'type 打字间隔毫秒' },
  }, ['action'], { ownerOnly: true }),
])

// 这些设备工具需要更长超时（截屏 / 浏览器操作 / 键鼠模拟）
const DEVICE_TOOL_TIMEOUTS = {
  screenshot: 30000,
  camera: 60000,
  mouse_control: 30000,
  keyboard_control: 30000,
  input_session: 25000,
  browser_control: 90000,
}

export class ToolRegistry {
  constructor({ devices, memory, files, config, selfUpdate = null, localExec = null, dataDir = null, scheduleStore = null, cronStore = null, approvals = null, emit = null, subagent = null, codeBridge = null, autopilot = null }) {
    this.devices = devices
    this.memory = memory
    this.files = files
    this.config = config
    this.selfUpdate = selfUpdate
    this.localExec = localExec
    this.subagent = subagent
    this.codeBridge = codeBridge
    this.autopilot = autopilot
    this.dataDir = dataDir || config?._dataDir || ''
    this.scheduleStore = scheduleStore
    this.cronStore = cronStore
    this.approvals = approvals
    this.emit = typeof emit === 'function' ? emit : null
    this.activeRunsFn = null
    this.restartPending = false
    this.local = new Map()
    this._registerLocalTools()
    this._registerSelfTools()
    this._registerMultimodalTools()
    this._registerStateTools()
    this._registerCronTools()
    this._registerPersonaTools()
    this._registerLocationTools()
    this._registerRestartTools()
    this._registerAdminTools()
    this._registerMetaTools()
    this._registerExtendedTools()
    this._registerAutoEvolveTool()
    if (this.config?.code?.enabled && this.codeBridge) this._registerCodeTools()
    else this._registerSubagentTools()
  }

  setAutopilot(autopilot) {
    this.autopilot = autopilot || null
  }

  /** 由 service/index.mjs 注入：当前活跃回合数（restart 工具等回合结束再真正重启） */
  setActiveRuns(fn) {
    this.activeRunsFn = typeof fn === 'function' ? fn : null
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
      async (args, ctx) => {
        if (this.config?.code?.enabled) throw makeError(ERROR_CODES.TOOL_DENIED, '已启用 PC 代码执行面：云端不再手改源码（self.write 已停用）')
        return su.write({ path: args.path, content: args.content, expectedHash: args.expectedHash, by: ctx.userId || null })
      },
      { approval: true, ownerOnly: true },
    )
    if (this.config?.code?.enabled) this.local.delete('self.write')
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
        mode: this.config?.code?.enabled ? 'git' : (args.mode || 'local'),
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
      'AI 图像生成 / 图生图：按文字描述生成图片（模型与通道由 config.multimodal.imageGeneration 决定）；可选传 imageId 引用用户发来的图片做参考图编辑。生成成功后图片会直接作为图片消息发给用户，不需要再调用 file.write。',
      {
        prompt: { type: 'string', description: '画面描述：主体、动作、场景、风格、配色、构图；图里要出现的文字直接写出来（最长 1000 字）' },
        size: { type: 'string', description: '可选：尺寸 宽x高，如 1024x1024、1280x720、1024x1536；默认 1024x1024' },
        imageId: { type: 'string', description: '可选：参考图文件 ID（用户发来图片时说明里的「文件ID」），用于图生图 / 按图编辑' },
        model: { type: 'string', description: '可选：模型名，默认按配置（config.multimodal.imageGeneration.model）' },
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
          result = await generateImage(this.config, { prompt, size: args.size || '1024*1024', model: args.model, imageBuffer, imageMime })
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
          note: `${result.fallback ? `主模型不可用，已降级到备用模型 ${result.model}。` : ''}图片已生成并直接发给用户（会话里会出现图片消息），不需要再调用 file.write。`,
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
        '列出当前用户自己还活着的日程。默认只看未完成的未来日程；includePast=true 看历史，includeDone=true 包含已完成，includeCancelled=true 包含已取消；days 可筛选现在起未来 N 天内开始的日程。已归档的完成/取消记录不在这里：最近 30 条在长期记忆「日程」区，更早的在日程历史里（用户问起过去的日程时按关键词查长期记忆）。',
        {
          includePast: { type: 'boolean', description: '是否包含已经开始的日程，默认 false' },
          includeDone: { type: 'boolean', description: '是否包含已完成（status=done）的日程，默认 false' },
          includeCancelled: { type: 'boolean', description: '是否包含已取消（status=cancelled）的日程，默认 false' },
          days: { type: 'number', description: '筛选现在起未来 N 天内开始的日程；仅正数生效' },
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
          if (Number(args.days) > 0) {
            const endMs = nowMs + Number(args.days) * 86400000
            items = items.filter((item) => Date.parse(item.startAt) <= endMs)
          }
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
        access: def.ownerOnly ? 'owner' : 'all',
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
      .filter((t) => !t.ownerOnly || isOwnerOrMaintainer(role))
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
    // 注意：这里会进 system prompt，描述必须保持稳定（别放设备在线数/时间等每回合会变的值，
    // 否则 system prompt 一变，上游 prompt 前缀缓存全断）。设备在线明细由 buildTurnContext 注入用户消息。
    const deviceNames = new Set(DEVICE_TOOLS.map((t) => t.name))
    const localNames = new Set(this.localExec ? LOCAL_TOOL_NAMES : [])
    const androidNativeNames = new Set(this._externalToolsFor({ userId, role })
      .filter((def) => def.provider === 'android-native')
      .map((def) => def.id))
    return this.schemas({ userId, role }).map((t) => {
      let suffix = ''
      if (deviceNames.has(t.name)) {
        suffix = localNames.has(t.name)
          ? '（默认天枢本地执行；需在设备上执行时传 device 参数）'
          : '（需设备在线）'
      } else if (androidNativeNames.has(t.name)) {
        suffix = '（手机外接工具，需 Android 设备在线）'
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

    const deviceDef = DEVICE_TOOLS.find((t) => t.name === name)
    if (!deviceDef) {
      throw makeError(ERROR_CODES.TOOL_NOT_FOUND, `未知工具：${name}`, { details: { tool: name } })
    }
    if (deviceDef.ownerOnly && !isOwnerOrMaintainer(ctx.role)) {
      throw makeError(ERROR_CODES.AUTH_FORBIDDEN, `工具 ${name} 仅 owner 可用`)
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
        : (DEVICE_TOOL_TIMEOUTS[name] || 15000)
    const raw = await this.devices.call(ctx.userId, name, rest, {
      target: device || null,
      preferred: ctx.defaultDeviceId || null,
      sourceDevice: ctx.sourceDevice || null,
      timeoutMs,
    })
    return { ok: true, data: this._postProcessDeviceMedia(ctx, name, raw) }
  }

  /** 设备工具返回的图片（截图 / 浏览器截图）转存为文件并作为图片消息发给用户，返回 fileId 供 image_understand 使用 */
  _postProcessDeviceMedia(ctx, toolName, raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.imageBase64 !== 'string' || !raw.imageBase64) return raw
    try {
      const buffer = Buffer.from(raw.imageBase64, 'base64')
      if (!buffer.length) return raw
      const { imageBase64, ...rest } = raw
      const send = rest.sendToUser !== false
      const extension = rest.mime === 'image/jpeg' ? '.jpg' : '.png'
      const requestedName = rest.mime === 'image/jpeg' && String(rest.fileName || '').toLowerCase().endsWith('.jpeg')
        ? `${String(rest.fileName).slice(0, -5)}.jpg`
        : rest.fileName
      const fileName = withExtension(requestedName, extension) || `${toolName}_${fileStamp()}${extension}`
      if (!send) {
        const entry = this.files.saveInbound(ctx.userId, { name: fileName, buffer, kind: 'generated_image', mime: rest.mime || 'image/png' })
        return { ...rest, fileId: entry.id, fileName: entry.name, size: entry.size, note: '截图已保存（未发送给用户）；可调用 image_understand(fileId) 查看内容。' }
      }
      const att = this._saveGeneratedMedia(ctx, { kind: 'image', fileName, buffer, mime: rest.mime || 'image/png' })
      return {
        ...rest,
        fileId: att.id,
        fileName: att.fileName,
        size: att.size,
        note: rest.note || '图片已直接作为图片消息发给用户；需要查看内容可调用 image_understand(fileId) 分析。',
      }
    } catch {
      return raw
    }
  }

  /** 解析用户文件：优先 fileId，否则按用户数据目录内相对/绝对路径（仅限当前用户目录） */
  _resolveUserFile(ctx, args = {}) {
    if (!ctx?.userId) throw new Error('缺少用户上下文')
    const fileId = args.fileId || args.imageId || ''
    if (fileId) {
      if (!this.files) throw new Error('文件通道未启用')
      const entry = this.files.get(ctx.userId, String(fileId))
      if (!entry) throw new Error(`找不到文件：${fileId}`)
      return entry
    }
    const raw = String(args.path || args.filePath || args.imagePath || args.archivePath || '').trim().replace(/^["']|["']$/g, '')
    if (!raw) throw new Error('需要 fileId（用户发来的文件 ID）或 path（用户文件区路径）')
    if (!this.dataDir) throw new Error('数据目录未启用')
    const base = userDir(this.dataDir, ctx.userId)
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(base, raw)
    const rel = path.relative(base, abs)
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('路径越界：只能访问当前用户自己的文件')
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`文件不存在：${raw}`)
    const name = path.basename(abs)
    return { id: null, path: abs, name, mime: mimeOfName(name), size: fs.statSync(abs).size }
  }

  /** 定时任务管理（对齐 Jarvis 的 cron__*：cron.add / cron.list / cron.update / cron.delete） */
  _registerCronTools() {
    const store = this.cronStore
    if (!store) return
    const tz = this.config?.scheduler?.timezone || 'Asia/Shanghai'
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
    const fail = (err) => {
      if (err && err.code) return err
      return makeError(ERROR_CODES.TOOL_EXEC_FAILED, err?.message || String(err))
    }
    const parseScheduleArg = (input) => {
      let s = input
      if (typeof s === 'string') {
        try { s = JSON.parse(s) } catch { throw new Error('schedule 需要是对象，例如 {"type":"daily","hour":9,"minute":0}') }
      }
      if (!s || typeof s !== 'object' || Array.isArray(s)) {
        throw new Error('schedule 需要是对象，例如 {"type":"daily","hour":9,"minute":0}')
      }
      const copy = { ...s }
      if (copy.type === 'at' && typeof copy.at === 'string') {
        const d = parseLocalDateTime(copy.at, tz)
        if (Number.isNaN(d.getTime())) throw new Error('一次性时间 at 格式不对（用 "YYYY-MM-DD HH:mm" 或毫秒时间戳）')
        copy.at = d.getTime()
      }
      return normalizeSchedule(copy)
    }
    const scheduleDesc = 'schedule 对象（8 类规则）：{type:"daily",hour,minute}｜{type:"weekly",dayOfWeek(0-6),hour,minute}｜'
      + '{type:"monthly",dayOfMonth(1-31),hour,minute}｜{type:"hourly",minute,quietHours?}｜{type:"every",minutes,quietHours?}（quietHours 形如 {start:23,end:7}，安静时段内不触发）｜'
      + '{type:"at",at:"YYYY-MM-DD HH:mm"}（一次性，执行后删除）｜{type:"dailyRandom",kind:"wake"|"sleep-start"}（每日随机时刻）｜'
      + `{type:"idle",idleHours,refireHours?,quietHours?:{start,end}}（空闲触发）。时间按 ${tz} 解释。`
    const scheduleProp = { type: 'object', description: scheduleDesc }
    const line = (c) => `- id: ${c.id} | ${c.enabled ? '启用' : '禁用'} | ${JSON.stringify(c.schedule)} | 下次：${c.nextRunAt || '空闲触发'} | 简介：${c.summary || '—'} | prompt：${c.prompt}`

    add('cron.add', `为当前用户创建定时任务（到点用该用户的人设和记忆执行 prompt，结果发回该用户）。${scheduleDesc}`, {
      id: { type: 'string', description: '可选：任务 id（不传自动生成）' },
      prompt: { type: 'string', description: '触发时执行的 prompt' },
      summary: { type: 'string', description: '给用户看的一句话简介（App 任务列表里展示）' },
      enabled: { type: 'boolean', description: '是否启用，默认 true' },
      schedule: scheduleProp,
    }, ['prompt', 'schedule'], async (args, ctx) => {
      try {
        const item = store.create(ctx.userId, {
          id: args.id ? String(args.id) : null,
          prompt: args.prompt,
          summary: args.summary,
          enabled: args.enabled !== false,
          schedule: parseScheduleArg(args.schedule),
        })
        return `✅ 已创建定时任务「${item.id}」（${item.enabled ? '启用' : '禁用'}）\n${line(item)}`
      } catch (err) {
        throw fail(err)
      }
    })

    add('cron.list', '列出当前用户自己的定时任务（全部，含禁用）。', {}, [], async (args, ctx) => {
      const items = store.list(ctx.userId)
      if (!items.length) return '⏰ 暂无定时任务'
      return `⏰ 你的定时任务（${items.length}）\n${items.map(line).join('\n')}`
    })

    add('cron.update', '修改当前用户已有的定时任务（只改传了的字段）。改 schedule 会按新规则重算下次触发。', {
      id: { type: 'string', description: '任务 id（先用 cron.list 查看）' },
      prompt: { type: 'string' },
      summary: { type: 'string' },
      enabled: { type: 'boolean' },
      schedule: scheduleProp,
    }, ['id'], async (args, ctx) => {
      try {
        const patch = {}
        if (args.prompt !== undefined) patch.prompt = args.prompt
        if (args.summary !== undefined) patch.summary = args.summary
        if (args.enabled !== undefined) patch.enabled = !!args.enabled
        if (args.schedule !== undefined) patch.schedule = parseScheduleArg(args.schedule)
        if (!Object.keys(patch).length) throw new Error('没有可修改的字段')
        const item = store.update(ctx.userId, String(args.id), patch)
        if (!item) throw new Error(`找不到定时任务：${args.id}`)
        return `✅ 已更新定时任务「${item.id}」\n${line(item)}`
      } catch (err) {
        throw fail(err)
      }
    })

    add('cron.delete', '删除当前用户自己的定时任务。', {
      id: { type: 'string', description: '任务 id' },
    }, ['id'], async (args, ctx) => {
      if (!store.remove(ctx.userId, String(args.id))) {
        throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, `找不到定时任务：${args.id}`)
      }
      return `✅ 已删除定时任务「${args.id}」`
    })
  }

  /** 人设工具（对齐 Jarvis 的 persona） */
  _registerPersonaTools() {
    if (!this.dataDir) return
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
    add('persona.get', '读取当前用户自己的 AI 人设（persona.md）。', {}, [], async (args, ctx) => {
      try {
        const text = fs.readFileSync(personaFile(this.dataDir, ctx.userId), 'utf8')
        return text.trim() ? text : '（还没有设置人设）'
      } catch {
        return '（还没有设置人设）'
      }
    })
    add('persona.update', '更新当前用户自己的 AI 人设。只在用户明确要求修改人设时调用。内容会完整替换 persona.md，并在下一轮对话生效。全局规则不能被修改。', {
      content: { type: 'string', description: '完整的新人设 Markdown 内容' },
    }, ['content'], async (args, ctx) => {
      const content = typeof args.content === 'string' ? args.content : ''
      if (!content.trim()) throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, 'content 不能为空')
      const file = personaFile(this.dataDir, ctx.userId)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content, 'utf8')
      return '✅ 人设已更新，下一轮对话生效。'
    })
  }

  /** 位置工具（对齐 Jarvis 的 my_location：优先手机定位，拿不到退回最近一次记录） */
  _registerLocationTools() {
    if (!this.dataDir) return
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
    add('my_location', '自动检测主人当前位置：优先用手机定位（android.location，需要 Android 手机在线且已授权定位）；拿不到就退回主人状态里最近一次记录的位置。成功会顺手写进主人状态的位置。', {
      forceRefresh: { type: 'boolean', description: '是否强制刷新手机定位（实时刷新，最多约 8 秒），默认 false' },
    }, [], async (args = {}, ctx) => {
      let phoneErr = ''
      try {
        const loc = await this.devices.call(ctx.userId, 'android.location', { fresh: !!args.forceRefresh }, { timeoutMs: 15000 })
        const lat = Number(loc?.lat)
        const lon = Number(loc?.lon)
        if (Number.isFinite(lat) && Number.isFinite(lon)) {
          const acc = Number(loc?.accuracy)
          try {
            updateUserContext(this.dataDir, ctx.userId, {
              location: { lat, lon, source: 'android', ...(Number.isFinite(acc) ? { accuracyM: Math.round(acc) } : {}) },
            })
          } catch {}
          return JSON.stringify({
            source: 'phone',
            precision: '手机定位',
            lat,
            lon,
            accuracy: Number.isFinite(acc) ? `${Math.round(acc)} 米` : null,
            provider: loc?.provider || '',
            ageSec: loc?.ageSec ?? null,
          }, null, 2)
        }
      } catch (err) {
        phoneErr = err?.message || String(err)
      }
      try {
        const last = readUserContext(this.dataDir, ctx.userId)?.location
        if (last && Number.isFinite(Number(last.lat)) && Number.isFinite(Number(last.lon))) {
          return JSON.stringify({
            source: 'user-context',
            precision: '最近一次记录（手机定位不可用）',
            lat: Number(last.lat),
            lon: Number(last.lon),
            city: last.city || undefined,
            district: last.district || undefined,
            address: last.address || undefined,
            at: last.at || undefined,
            note: phoneErr || undefined,
          }, null, 2)
        }
      } catch {}
      throw makeError(ERROR_CODES.TOOL_EXEC_FAILED, `无法检测位置：手机定位不可用${phoneErr ? `（${phoneErr}）` : ''}，主人状态里也没有位置记录`)
    })
  }

  /** 重启天枢服务（supervisor 控制口；等回合结束后执行，不打断当前回复） */
  _registerRestartTools() {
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
    add('restart', '重启北极星天枢服务（supervisor 会拉起新进程并做健康检查）。本回合会正常收尾，等当前所有活跃回合结束后才真正重启，不打断回复。', {}, [], async () => {
      if (this.restartPending) return '⏳ 已经有一次重启在排队了。'
      const host = this.config?.server?.controlHost || '127.0.0.1'
      const port = Number(this.config?.server?.controlPort) || 17781
      const trigger = () => {
        try {
          const req = http.request({ host, port, path: '/restart', method: 'POST', timeout: 5000 }, (res) => res.resume())
          req.on('error', () => {})
          req.on('timeout', () => req.destroy())
          req.end()
        } catch {}
      }
      const active = () => {
        try { return Number(this.activeRunsFn?.() ?? 0) } catch { return 0 }
      }
      if (active() <= 0) {
        trigger()
        return '🔄 已请求重启北极星天枢服务（supervisor 会拉起新进程并做健康检查）。'
      }
      this.restartPending = true
      const timer = setInterval(() => {
        if (active() > 0) return
        clearInterval(timer)
        this.restartPending = false
        trigger()
      }, 500)
      timer.unref?.()
      return '🔄 已安排重启：等当前回合结束后，supervisor 会重启天枢服务并做健康检查。'
    })
  }

  /** 管理员权限远程授权（对齐 Jarvis 的 admin_request）：天权 App 审批 → 天玑 PC 提权执行 */
  _registerAdminTools() {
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
    const clip = (text, max) => {
      const s = String(text || '')
      if (s.length <= max) return s
      return `${s.slice(0, max)}\n…（已截断，共 ${s.length} 字符）`
    }
    add('admin_request',
      '申请管理员权限执行命令：向主人手机（天权 App）推送授权请求，主人点「允许」后在天玑 PC（Windows）上以管理员权限运行 PowerShell 命令并返回输出。'
      + '首次使用前需 action=setup 注册计划任务（在 PC 上点一次 UAC）。仅 owner 可用。',
      {
        action: { type: 'string', enum: ['setup', 'run', 'status'], description: 'setup=注册计划任务（一次性）；run=申请授权并执行（默认）；status=查看状态' },
        summary: { type: 'string', description: 'run：向主人说明要做什么、为什么（显示在授权卡片里）' },
        command: { type: 'string', description: 'run：要执行的 PowerShell 命令/脚本' },
        workDir: { type: 'string', description: 'run：工作目录，默认 C:\\Windows\\System32' },
        timeoutSec: { type: 'number', description: 'run：命令超时秒数，默认 120，最大 1800' },
      },
      [],
      async (args = {}, ctx) => {
        const action = String(args.action || 'run')
        const fail = (msg) => makeError(ERROR_CODES.TOOL_EXEC_FAILED, msg)
        try {
          if (action === 'setup') {
            const r = await this.devices.call(ctx.userId, 'admin.setup', {}, { timeoutMs: 210000 })
            return `✅ ${r?.message || '管理员通道已就绪'}（${r?.taskName || 'PolarisAdminBridge'}${r?.already ? '，已存在' : ''}）`
          }
          if (action === 'status') {
            const r = await this.devices.call(ctx.userId, 'admin.status', {}, { timeoutMs: 20000 })
            return JSON.stringify(r, null, 2)
          }
          // run：先走审批（每次都要主人手机点允许），通过后再让天玑提权执行
          const command = String(args.command || '').trim()
          const summary = String(args.summary || '').trim()
          if (!command) throw new Error('缺少 command：要管理员权限执行的 PowerShell 命令')
          if (!summary) throw new Error('缺少 summary：说明要做什么、为什么（显示在授权卡片里）')
          if (!this.approvals || typeof this.approvals.create !== 'function') throw new Error('审批组件未启用，无法发起授权')
          const timeoutSec = Math.min(Math.max(Number(args.timeoutSec) || 120, 10), 1800)
          const { approval, wait } = this.approvals.create({
            userId: ctx.userId,
            runId: ctx.runId || null,
            tool: 'admin_request',
            args: { command },
            reason: summary,
          })
          try { this.emit?.(ctx.userId, 'approval.request', { runId: ctx.runId || null, sessionId: ctx.sessionId || null, approval }) } catch {}
          const decision = await wait
          if (!decision?.approved) {
            if (decision?.reason === 'TIMEOUT') return '⏰ 授权请求超时（主人未在手机上及时处理），命令未执行。'
            return '🚫 主人拒绝了本次管理员授权，命令未执行。'
          }
          const r = await this.devices.call(ctx.userId, 'admin.exec', {
            command,
            workDir: args.workDir,
            timeoutSec,
          }, { timeoutMs: (timeoutSec + 100) * 1000 })
          const parts = [
            r?.ok
              ? `✅ 执行成功（退出码 0，用时 ${r?.durationMs ?? '?'}ms）`
              : `⚠️ 执行完成但退出码 ${r?.exitCode}${r?.timedOut ? '（命令超时被终止）' : ''}`,
          ]
          const stdout = String(r?.stdout || '').trim()
          const stderr = String(r?.stderr || '').trim()
          if (stdout) parts.push(`输出：\n${clip(stdout, 6000)}`)
          if (stderr) parts.push(`错误输出：\n${clip(stderr, 4000)}`)
          if (!stdout && !stderr) parts.push('（无输出）')
          return parts.join('\n\n')
        } catch (err) {
          throw fail(err?.message || String(err))
        }
      },
      { ownerOnly: true },
    )
  }

  /** 扩展系统工具：天气 / 高德 / 日历节日 / 笔记 / 文件生成 / 读 Word / 解压 / 表情包 / 图片·视频理解 / 邮件 */
  _registerExtendedTools() {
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
    const fail = (err) => {
      if (err && err.code) return err
      return makeError(ERROR_CODES.TOOL_EXEC_FAILED, err?.message || String(err))
    }

    add('weather_query', '查询指定地点（中英文地名/城市名均可）的实时天气和未来 1-7 天预报（Open-Meteo，免 Key）。', {
      location: { type: 'string', description: '地点，例如：北京、上海、Tokyo、New York' },
      days: { type: 'integer', description: '预报天数 1-7，默认 1=仅今天；2=今天+明天' },
    }, ['location'], async (args) => {
      try {
        return await queryWeather({ location: args.location, days: args.days })
      } catch (err) { throw fail(err) }
    })

    add('amap', '高德地图能力（需高德 Web 服务 Key，可在设置页工具配置或 action=setup 配置）。action：setup=保存 key；regeo=坐标反查地址（lat/lon）；poi=周边搜索（lat/lon，可选 keywords/radius/type）；route=路径规划（destination，可选 origin/mode/city）；traffic=实时路况（lat/lon，可选 radius）；weather=天气（city 或 lat/lon，extensions=base 实时 / all 预报）。坐标 GCJ-02。', {
      action: { type: 'string', enum: ['setup', 'regeo', 'poi', 'route', 'traffic', 'weather'], description: '操作类型' },
      lat: { type: 'number', description: '纬度' },
      lon: { type: 'number', description: '经度' },
      keywords: { type: 'string', description: 'poi 搜索关键词，如 美食、加油站' },
      radius: { type: 'integer', description: 'poi/traffic 半径（米）；poi 默认 2000，traffic 默认 1000' },
      type: { type: 'string', description: 'poi 类型码，如 050000=餐饮' },
      origin: { type: 'string', description: 'route 起点：地址名或 "lon,lat"；不传则用 lat/lon' },
      destination: { type: 'string', description: 'route 终点：地址名 或 "lon,lat"' },
      mode: { type: 'string', enum: ['driving', 'walking', 'transit', 'riding'], description: 'route 出行方式，默认 driving' },
      city: { type: 'string', description: 'weather 城市名或 adcode；transit 需城市名' },
      extensions: { type: 'string', enum: ['base', 'all'], description: 'weather：base=实时（默认），all=多日预报' },
      key: { type: 'string', description: 'setup：高德 Web 服务 Key' },
      privateKey: { type: 'string', description: 'setup：数字签名私钥（可选）' },
    }, ['action'], async (args, ctx) => {
      if (!this.dataDir) throw fail(new Error('工具存储未启用'))
      try {
        return await handleAmap({ dataDir: this.dataDir, userId: ctx.userId, args })
      } catch (err) { throw fail(err) }
    })

    add('cn_calendar', '查询某天的中国法定日历：是否工作日、是否调休、节假日名称（数据源 NateScarlet/holiday-cn，多镜像容错，离线按周末降级）。', {
      date: { type: 'string', description: '查询日期 YYYY-MM-DD，不填默认今天' },
    }, [], async (args) => {
      try {
        const result = await queryCnCalendar({ date: args.date, timeZone: this.config?.scheduler?.timezone })
        return JSON.stringify(result, null, 2)
      } catch (err) { throw fail(err) }
    })

    add('festival_query', '查询某一天世界各地的节日和纪念日（中国及 20 个主要国家公共假日 + 常见国际节日/纪念日）。', {
      date: { type: 'string', description: '查询日期 YYYY-MM-DD，不填默认今天' },
    }, [], async (args) => {
      try {
        const result = await queryFestival({ date: args.date, timeZone: this.config?.scheduler?.timezone })
        return JSON.stringify(result, null, 2)
      } catch (err) { throw fail(err) }
    })

    add('notes.add', '添加一条笔记/待办/日程文本记录（每用户独立）。type=task 待办（可 due）、note 笔记（按 tag 分文件）、schedule 纯文本日程记录（不会提醒，需要提醒请用 schedule.add）。', {
      type: { type: 'string', enum: ['task', 'note', 'schedule'], description: '记录类型' },
      title: { type: 'string', description: '标题或简短描述' },
      content: { type: 'string', description: '详细内容（可选）' },
      tag: { type: 'string', description: 'note 专用：标签/分类（同标签存同一文件）' },
      due: { type: 'string', description: 'task/schedule 专用：截止或计划时间（YYYY-MM-DD 或文字）' },
    }, ['type', 'title'], async (args, ctx) => {
      if (!this.dataDir) throw fail(new Error('笔记存储未启用'))
      try { return notesAdd(this.dataDir, ctx.userId, args) } catch (err) { throw fail(err) }
    })

    add('notes.read', '读取当前用户的笔记/待办/日程文本记录。', {
      type: { type: 'string', enum: ['task', 'schedule', 'note'], description: '记录类型' },
      tag: { type: 'string', description: 'note 专用：标签；不传则列出所有笔记文件' },
    }, ['type'], async (args, ctx) => {
      if (!this.dataDir) throw fail(new Error('笔记存储未启用'))
      try { return notesRead(this.dataDir, ctx.userId, args) } catch (err) { throw fail(err) }
    })

    add('notes.task_done', '把待办（notes.add type=task 写入的 tasks.md）里匹配关键词的待办标记为已完成。', {
      keyword: { type: 'string', description: '任务标题关键词' },
    }, ['keyword'], async (args, ctx) => {
      if (!this.dataDir) throw fail(new Error('笔记存储未启用'))
      try { return notesTaskDone(this.dataDir, ctx.userId, args) } catch (err) { throw fail(err) }
    })

    add('file_builder', '生成文件并发给用户：txt / md / docx / xlsx / pdf。文档型（txt/md/docx/pdf）用 content（纯文本）或 blocks（结构化：heading/paragraph/list/table/code）；表格型（xlsx）用 sheets（多工作表）。文件会直接作为文件消息发回给用户。', {
      format: { type: 'string', enum: ['txt', 'md', 'docx', 'xlsx', 'pdf'], description: '文件格式' },
      fileName: { type: 'string', description: '输出文件名（扩展名可省略，自动补全）' },
      title: { type: 'string', description: '文档标题（txt/md/docx/pdf 生效）' },
      content: { type: 'string', description: '纯文本内容（快捷方式，优先于 blocks）' },
      blocks: { type: 'array', description: '结构化内容块 [{ type: "heading"|"paragraph"|"list"|"table"|"code", text?, level?, ordered?, items?, header?, rows? }]' },
      sheets: { type: 'array', description: 'xlsx 工作表 [{ name?, rows: [[...]] }]' },
      sendToUser: { type: 'boolean', description: '是否发回给用户，默认 true' },
    }, ['format'], async (args, ctx) => {
      try {
        if (!this.files) throw new Error('文件通道未启用')
        const { buildFileBuffer } = await import('./file-writers/index.mjs')
        const { buffer, extension } = await buildFileBuffer(args.format, {
          title: args.title,
          content: args.content,
          blocks: args.blocks,
          sheets: args.sheets,
        })
        const base = String(args.fileName || `${args.title || '文档'}_${fileStamp()}`)
          .trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 80)
        const fileName = withExtension(base, extension) || `文档_${fileStamp()}${extension}`
        if (args.sendToUser === false) {
          const entry = this.files.saveInbound(ctx.userId, { name: fileName, buffer, kind: 'generated_file', mime: mimeOfName(fileName) })
          return { fileId: entry.id, fileName: entry.name, size: entry.size, format: args.format, sent: false, note: '文件已生成并保存（未发送给用户）。' }
        }
        const att = this._saveGeneratedMedia(ctx, { kind: 'file', fileName, buffer, mime: mimeOfName(fileName) })
        return {
          fileId: att.id,
          fileName: att.fileName,
          size: att.size,
          format: args.format,
          sent: true,
          note: '文件已生成并直接发给用户（会话里会出现文件消息），不需要再调用 file.write。',
        }
      } catch (err) { throw fail(err) }
    })

    add('read_word', '解析 Word (.docx) 文档内容（纯文本或 Markdown）。传 fileId（用户发来的文件 ID）或 path（当前用户文件区路径）。', {
      fileId: { type: 'string', description: '文件 ID（用户发来文件时说明里的「文件ID」）' },
      path: { type: 'string', description: '相对用户数据目录的文件路径（可选）' },
      format: { type: 'string', enum: ['text', 'markdown'], description: '输出格式：text 纯文本（默认）或 markdown' },
    }, [], async (args, ctx) => {
      try {
        const entry = this._resolveUserFile(ctx, args)
        if (!/\.docx$/i.test(entry.name || '')) throw new Error(`只支持 .docx 格式的 Word 文档：${entry.name || ''}`)
        const { readDocxBuffer } = await import('./word-reader.mjs')
        const buffer = fs.readFileSync(entry.path)
        return await readDocxBuffer(buffer, { format: args.format || 'text' })
      } catch (err) { throw fail(err) }
    })

    add('unzip_file', '解压压缩文件（zip / rar / 7z / tar.gz 等）到当前用户的文件目录。传 fileId（用户发来的压缩包 ID）或 path；targetDir 默认 files/unzipped/<时间戳>/。', {
      fileId: { type: 'string', description: '压缩包文件 ID' },
      path: { type: 'string', description: '用户文件区内的压缩包路径' },
      archivePath: { type: 'string', description: '同 path' },
      targetDir: { type: 'string', description: '解压到哪个目录（相对用户数据目录；默认 files/unzipped/<时间戳>/）' },
    }, [], async (args, ctx) => {
      try {
        const entry = this._resolveUserFile(ctx, args)
        const base = userDir(this.dataDir, ctx.userId)
        const targetRel = String(args.targetDir || '').trim() || `files/unzipped/${fileStamp()}`
        const targetAbs = path.isAbsolute(targetRel) ? path.resolve(targetRel) : path.resolve(base, targetRel)
        const rel = path.relative(base, targetAbs)
        if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('targetDir 越界：只能解压到当前用户自己的目录')
        const { unzipArchive } = await import('./unzip.mjs')
        const result = await unzipArchive({ archivePath: entry.path, targetDir: targetAbs })
        return `✅ 解压成功\n格式：${result.ext}\n来源：${entry.name}\n目标：${rel.split(path.sep).join('/') || '.'}\n文件数：${result.count} 个`
      } catch (err) { throw fail(err) }
    })

    add('abstract_image', '抽象沙雕图（表情包）+ 表情库。generate（默认）：按语境生成抽象图并直接发给用户（仅主人/主会话），visibility=public 时额外存入家庭共享库（疑似个人信息强制私有）；list：搜索表情库（scope: mine/shared/all）；send：从表情库挑一张发送；unshare：撤回共享库图片。', {
      action: { type: 'string', enum: ['generate', 'list', 'send', 'unshare'], description: '操作：generate（默认）/ list / send / unshare' },
      scene: { type: 'string', description: 'generate：语境/画面描述' },
      caption: { type: 'string', description: 'generate：可选，图片里叠加的文字（梗文案）' },
      style: { type: 'string', description: 'generate：可选，覆盖默认抽象风格' },
      tags: { type: 'array', items: { type: 'string' }, description: 'generate：可选标签' },
      visibility: { type: 'string', enum: ['private', 'public'], description: 'generate：private（默认）或 public（加入家庭共享库）' },
      size: { type: 'string', description: 'generate：尺寸，默认 1024x1024' },
      model: { type: 'string', description: 'generate：可选模型' },
      saveToLibrary: { type: 'boolean', description: 'generate：是否存入个人表情库（默认 true）' },
      sendToUser: { type: 'boolean', description: 'generate：是否直接发给用户（默认 true）' },
      scope: { type: 'string', enum: ['mine', 'shared', 'all'], description: 'list/send：范围，默认 mine（send 默认 all）' },
      id: { type: 'string', description: 'send/unshare：表情库条目 id' },
      query: { type: 'string', description: 'list/send/unshare：关键词' },
      limit: { type: 'integer', description: 'list：返回条数，默认 20' },
    }, [], async (args, ctx) => {
      if (!this.dataDir) throw fail(new Error('表情库未启用'))
      try {
        return await handleAbstractImage({
          dataDir: this.dataDir,
          config: this.config,
          userId: ctx.userId,
          role: ctx.role,
          args,
          saveMedia: (m) => this._saveGeneratedMedia(ctx, { kind: 'image', ...m }),
        })
      } catch (err) { throw fail(err) }
    })

    add('image_understand', '图片理解：用视觉大模型分析一张图片（可描述内容或回答关于图片的问题）。传 fileId（用户发来的/截图/生成的图片文件 ID）或 path。支持 png/jpg/jpeg/webp/gif/bmp，≤20MB。', {
      fileId: { type: 'string', description: '图片文件 ID' },
      imageId: { type: 'string', description: '同 fileId' },
      path: { type: 'string', description: '用户文件区内的图片路径（可选）' },
      imagePath: { type: 'string', description: '同 path' },
      question: { type: 'string', description: '想从图片里知道什么；不传则描述图片内容' },
      model: { type: 'string', description: '可选：覆盖视觉模型' },
    }, [], async (args, ctx) => {
      try {
        if (!isCapabilityConfigured(this.config, 'imageUnderstanding')) throw new Error('服务端未配置图片理解能力')
        const entry = this._resolveUserFile(ctx, args)
        if (kindOfFile(entry.mime, entry.name) !== 'image') throw new Error(`不是图片文件：${entry.name || ''}`)
        const stat = fs.statSync(entry.path)
        if (stat.size > 20 * 1024 * 1024) throw new Error('图片超过 20MB 限制')
        const buffer = fs.readFileSync(entry.path)
        const res = await understandImage(this.config, {
          buffer,
          mime: entry.mime || 'image/png',
          prompt: String(args.question || '').trim() || '请描述这张图片的内容。',
          model: args.model,
        })
        return `🖼️ 图片理解（${res.model}）：\n${res.text}`
      } catch (err) { throw fail(err) }
    })

    add('video_understand', '视频理解：用 ffmpeg 从视频均匀（或按间隔）抽帧，交给视觉大模型按时间顺序分析画面内容；可回答问题。传 fileId（用户发来的视频文件 ID）或 path。只处理画面，不做音频转写。', {
      fileId: { type: 'string', description: '视频文件 ID' },
      path: { type: 'string', description: '用户文件区内的视频路径（可选）' },
      filePath: { type: 'string', description: '同 path' },
      question: { type: 'string', description: '想从视频里知道什么；不传则描述视频画面内容' },
      frames: { type: 'integer', description: '均匀抽帧数量，默认 8（最多 24）' },
      intervalSeconds: { type: 'number', description: '按固定秒数间隔抽帧（指定后忽略 frames）' },
      startSeconds: { type: 'number', description: '起始时间（秒），默认 0' },
      endSeconds: { type: 'number', description: '结束时间（秒），默认到结尾' },
      maxWidth: { type: 'integer', description: '每帧最大宽度像素，默认 768' },
      model: { type: 'string', description: '可选：覆盖视觉模型' },
    }, [], async (args, ctx) => {
      try {
        const entry = this._resolveUserFile(ctx, args)
        const { understandVideoFile, formatDuration } = await import('./video-understanding.mjs')
        const res = await understandVideoFile({
          config: this.config,
          dataDir: this.dataDir,
          userId: ctx.userId,
          filePath: entry.path,
          question: args.question,
          model: args.model,
          frames: args.frames,
          intervalSeconds: args.intervalSeconds,
          startSeconds: args.startSeconds,
          endSeconds: args.endSeconds,
          maxWidth: args.maxWidth,
        })
        const meta = res.meta || {}
        const head = `🎞️ 视频理解（${res.model}）\n时长 ${formatDuration(meta.duration)}｜${meta.width}×${meta.height}${meta.fps ? `｜${meta.fps} fps` : ''}${meta.hasAudio ? '｜有音轨' : '｜无音轨'}｜抽帧 ${res.frames.length} 张`
        return `${head}\n\n${res.analysis}`
      } catch (err) { throw fail(err) }
    })

    add('email', '邮箱读取（IMAP；需邮箱地址和 IMAP 授权码，可在设置页工具配置或 action=setup 配置）。action：setup=保存配置并验证连接；list=列出最近邮件（folder/limit）；search=搜索邮件（subject/from/text/since）；read=读取指定邮件正文（uid）。', {
      action: { type: 'string', enum: ['list', 'search', 'read', 'setup'], description: '操作类型' },
      folder: { type: 'string', description: '邮件文件夹，默认 INBOX' },
      limit: { type: 'integer', description: '数量，默认 10' },
      uid: { type: 'integer', description: 'read 专用：邮件 uid' },
      subject: { type: 'string', description: 'search：主题关键词' },
      from: { type: 'string', description: 'search：发件人关键词' },
      text: { type: 'string', description: 'search：正文关键词' },
      since: { type: 'string', description: 'search：起始日期 YYYY-MM-DD' },
      email: { type: 'string', description: 'setup：邮箱地址' },
      password: { type: 'string', description: 'setup：IMAP 授权码（不是登录密码）' },
      imapHost: { type: 'string', description: 'setup：IMAP 服务器（默认 imap.163.com）' },
      smtpHost: { type: 'string', description: 'setup：SMTP 服务器（默认 smtp.163.com）' },
    }, ['action'], async (args, ctx) => {
      if (!this.dataDir) throw fail(new Error('工具存储未启用'))
      try {
        const { handleEmail } = await import('./email.mjs')
        return await handleEmail({ dataDir: this.dataDir, userId: ctx.userId, args })
      } catch (err) { throw fail(err) }
    })

    add('ledger', '记账本工具（手机支付通知 / 银行短信自动记账的配套）。action=summary 按月份统计（支出/收入/分类排行/预算进度，month 默认本月，传 "all" 看全部）；action=list 查明细（可按 month/category/keyword/direction 筛选，返回带 id 的账目行）；action=add 手动补录一笔（现金消费、漏记的，amount 必填；不填 category 会按商户/备注自动分类）；action=update 修改一笔（id + 要改的字段：amount/direction/merchant/category/detail/time/note）；action=delete 删除一笔（id）；action=budget 查看预算，传 monthly 设置月预算（超过时自动提醒一次，0=取消）；action=chart 生成当月账单图表（分类环形图+近6月趋势）并直接发回给用户。用法示例：主人问「这个月花了多少/餐饮花了多少」→ summary；「昨天那笔记错了」→ list 找 id → update；「现金买菜 20」→ add。', {
      action: { type: 'string', enum: ['summary', 'list', 'add', 'update', 'delete', 'budget', 'chart'], description: '操作类型' },
      month: { type: 'string', description: '月份 YYYY-MM；summary/chart 默认当前月，summary 可用 "all" 统计全部' },
      category: { type: 'string', description: 'list 筛选：分类（餐饮/交通出行/购物/娱乐/医疗/学习/人情/其他）' },
      keyword: { type: 'string', description: 'list 筛选：关键词（商户/备注/分类/渠道）' },
      direction: { type: 'string', enum: ['expense', 'income'], description: 'list 筛选：expense 支出 / income 收入' },
      limit: { type: 'integer', description: 'list 返回条数，默认 20' },
      id: { type: 'string', description: 'update / delete 必填：账目 id（形如 led_xxxxxxxx）' },
      amount: { type: 'number', description: 'add 必填 / update 可选：金额（元）' },
      merchant: { type: 'string', description: '商户/对象，如「美团」「北京地铁」' },
      detail: { type: 'string', description: '子类，如「外卖/餐饮」「打车」' },
      time: { type: 'string', description: '时间（本地 "YYYY-MM-DD HH:mm" 或 ISO 8601），不传=现在' },
      note: { type: 'string', description: '备注' },
      monthly: { type: 'number', description: 'budget 专用：月预算金额（元），0=取消；不传=查看' },
    }, ['action'], async (args, ctx) => {
      if (!this.dataDir) throw fail(new Error('账本未启用'))
      try {
        const { LedgerStore } = await import('./ledger-store.mjs')
        const nl = await import('./notify-ledger.mjs')
        const store = this._ledgerStore || (this._ledgerStore = new LedgerStore(this.dataDir, {
          timezone: this.config?.scheduler?.timezone || 'Asia/Shanghai',
        }))
        const userId = ctx.userId
        if (!userId) throw new Error('缺少用户上下文')
        const tz = store.timezone
        switch (args.action) {
          case 'summary': {
            const month = args.month === 'all' ? 'all' : (args.month || store.monthKey(new Date()))
            const ledger = store.read(userId)
            const summary = store.summarize(ledger.entries, { month: month === 'all' ? '' : month })
            const budget = month === 'all' ? null : store.budgetStatus(ledger, month)
            return nl.formatSummaryText(summary, { month, budget })
          }
          case 'list': {
            const list = nl.listLedgerEntries(store, userId, {
              month: args.month || '',
              category: args.category || '',
              keyword: args.keyword || '',
              direction: args.direction || '',
              limit: args.limit || 20,
            })
            if (!list.length) return '没有符合条件的账目。'
            return `共 ${list.length} 条（最新在前）：\n${list.map((e) => nl.formatEntryLine(e, tz)).join('\n')}`
          }
          case 'add': {
            if (args.amount === undefined) throw new Error('add 需要 amount（金额，元）')
            const { entry, budgetText } = nl.addManualEntry(store, userId, {
              amount: args.amount,
              direction: args.direction,
              merchant: args.merchant,
              category: args.category,
              detail: args.detail,
              time: args.time,
              note: args.note,
            })
            return `✅ 已补录：${nl.formatEntryLine(entry, tz)}${budgetText ? `\n${budgetText}` : ''}`
          }
          case 'update': {
            if (!args.id) throw new Error('update 需要 id')
            const patch = {}
            for (const k of ['amount', 'direction', 'merchant', 'category', 'detail', 'time', 'note']) {
              if (args[k] !== undefined) patch[k] = args[k]
            }
            const { entry, budgetText } = nl.updateLedgerEntry(store, userId, args.id, patch)
            return `✅ 已修改：${nl.formatEntryLine(entry, tz)}${budgetText ? `\n${budgetText}` : ''}`
          }
          case 'delete': {
            if (!args.id) throw new Error('delete 需要 id')
            const entry = nl.deleteLedgerEntry(store, userId, args.id)
            return `🗑️ 已删除：${nl.formatEntryLine(entry, tz)}`
          }
          case 'budget': {
            if (args.monthly === undefined) {
              const st = nl.getBudgetStatus(store, userId, store.monthKey(new Date()))
              if (!st.monthly) return '还没设置月预算。用 action=budget, monthly=<金额> 设置（0 取消）。'
              const state = st.exceeded ? `⚠️ 已超支 ¥${(st.spent - st.monthly).toFixed(2)}` : `剩余 ¥${st.remaining.toFixed(2)}`
              return `本月预算 ¥${st.monthly.toFixed(2)}｜已花 ¥${st.spent.toFixed(2)}（已用 ${st.percent}%）｜${state}`
            }
            nl.setMonthlyBudget(store, userId, args.monthly)
            const st = nl.getBudgetStatus(store, userId, store.monthKey(new Date()))
            if (!st.monthly) return '✅ 已取消月度预算。'
            const tail = st.exceeded
              ? `⚠️ 按当前支出已经超支 ¥${(st.spent - st.monthly).toFixed(2)}`
              : `本月已花 ¥${st.spent.toFixed(2)}，还剩 ¥${st.remaining.toFixed(2)}`
            return `✅ 已设月预算 ¥${st.monthly.toFixed(2)}，超过时会自动提醒一次（每月最多一次）。${tail}`
          }
          case 'chart': {
            const month = /^\d{4}-\d{2}$/.test(String(args.month || '')) ? args.month : store.monthKey(new Date())
            const { renderLedgerChart } = await import('./ledger-chart.mjs')
            const res = await renderLedgerChart(store, userId, { month })
            this._saveGeneratedMedia(ctx, { kind: 'image', fileName: `账单-${res.month}.png`, buffer: res.buffer, mime: 'image/png' })
            return `✅ 已生成 ${res.month} 账单图表并直接发回给用户；当月支出 ¥${res.summary.expense.toFixed(2)}，共 ${res.summary.count} 笔。`
          }
          default:
            throw new Error('未知 action')
        }
      } catch (err) { throw fail(err) }
    })
  }

  /** auto-evolve 自动演进开关（owner）：持久化在 workspace/auto-evolve-config.json，立即生效 */
  _registerAutoEvolveTool() {
    this.local.set('auto_evolve', {
      name: 'auto_evolve',
      description: '开关 auto-evolve 自动演进（代码层按 ROADMAP 每天自动挑一步小改进，生成任务走 PC 代码代理）。action：status=查看开关状态；on=打开（立即检查是否该派单）；off=关闭（不再派新单）。仅 owner 可用。',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'on', 'off'], description: '默认 status' },
        },
        required: [],
        additionalProperties: true,
      },
      exec: 'local',
      ownerOnly: true,
      handler: async (args, ctx) => {
        const action = String(args?.action || 'status').toLowerCase()
        if (!ctx.userId) throw makeError(ERROR_CODES.AUTH_UNAUTHENTICATED, '缺少用户上下文')
        let kick = null
        if (action === 'on') {
          setAutoEvolveToggle(this.dataDir, ctx.userId, true)
          try { kick = await this.autopilot?.kick?.(ctx.userId) } catch (err) { kick = { error: String(err?.message || err) } }
        } else if (action === 'off') {
          setAutoEvolveToggle(this.dataDir, ctx.userId, false)
          try { this.autopilot?.onToggle?.(ctx.userId, false) } catch {}
        }
        const t = readAutoEvolveToggle(this.dataDir, ctx.userId)
        return { enabled: t.enabled, updatedAt: t.updatedAt, codeChannel: !!this.config?.code?.enabled, kick }
      },
    })
  }

  /** PC 代码代理工具（docs/PC-CODE-WORKER-DESIGN.md §2.4）：主会话只转发原始需求/指令 */
  _registerCodeTools() {
    const cb = this.codeBridge
    if (!cb) return
    const fail = (err) => makeError(ERROR_CODES.TOOL_EXEC_FAILED, err?.message || String(err))
    const add = (name, description, properties, required, handler, extra = {}) => {
      this.local.set(name, {
        name,
        description,
        inputSchema: { type: 'object', properties, required, additionalProperties: true },
        exec: 'local',
        handler,
        ...extra,
      })
    }

    add('pc.code_task', '把主人的代码修改 / 代码查询 / 电脑操作需求转发给 PC 代码代理（原文转发，不要自己整理成结构化任务书）。日常聊天、日程、提醒不要调用。派单是异步的：立即返回 taskId，完成后结果会由系统带回对话。', {
      kind: { type: 'string', enum: ['change', 'query', 'computer'], description: 'change=代码修改；query=只读代码查询（某功能现在怎么实现的）；computer=操作电脑桌面' },
      text: { type: 'string', description: '主人的原始需求原文（尽量保留原话）' },
      context: { type: 'string', description: '可选：相关对话上下文/账本引用' },
      fileId: { type: 'string', description: 'computer 文件投送：当前用户 outbox 文件 ID' },
      targetPath: { type: 'string', description: 'computer 文件投送：PC 上明确的目标路径' },
    }, ['kind', 'text'], async (args, ctx) => {
      try { return JSON.stringify(await cb.requestTask(ctx.userId, { kind: args.kind || 'change', requirement: args.text, context: args.context || '', source: 'manual', fileId: args.fileId || null, targetPath: args.targetPath || null }), null, 2) } catch (err) { throw fail(err) }
    }, { ownerOnly: true })

    add('pc.code_command', '向 PC 代码代理发指令。actions 只能是：interrupt(打断运行中的子代理)、cancel(取消任务)、merge(合并到本地 main)、push(推送到 origin main)、deploy(上线)。merge/push/deploy 必须主人明确说出才可以调用，不得擅自调用；主人说“合并推送上线”可传 ["merge","push","deploy"]，只说一部分就只传那部分。打断前先用 pc.code_status 找到目标 taskId/agentId；多个在跑或对不上先问主人。', {
      actions: { type: 'array', description: '动作数组：interrupt / cancel / merge / push / deploy 的组合' },
      taskId: { type: 'string', description: '目标任务 ID（可选）' },
      agentId: { type: 'string', description: '目标功能组/子代理 ID（可选）' },
      epicId: { type: 'string', description: '目标 Epic ID（可选）' },
      note: { type: 'string', description: '备注（可选）' },
    }, ['actions'], async (args, ctx) => {
      try { return JSON.stringify(cb.command(ctx.userId, { actions: args.actions, taskId: args.taskId || null, agentId: args.agentId || null, epicId: args.epicId || null, note: args.note || '' }), null, 2) } catch (err) { throw fail(err) }
    }, { ownerOnly: true })

    add('pc.code_answer', '回复 PC 代码代理提出的问题（需求冲突 / 澄清 / 审批）。只有主人给出明确回答后才调用，answer 写主人的决定原文。', {
      questionId: { type: 'string', description: '问题编号' },
      answer: { type: 'string', description: '主人的回答/决定' },
    }, ['questionId', 'answer'], async (args, ctx) => {
      try { return JSON.stringify(cb.answer(ctx.userId, { questionId: args.questionId, answer: args.answer }), null, 2) } catch (err) { throw fail(err) }
    }, { ownerOnly: true })

    add('pc.code_status', '查看 PC 代码代理状态：是否在线、运行中/排队中/待指令的任务与子代理、待主人回答的问题、最近结果、已部署 commit。主人问“在跑什么/做到哪了”或要打断前调用。', {}, [], async (_args, ctx) => {
      try { return JSON.stringify(cb.status(ctx.userId), null, 2) } catch (err) { throw fail(err) }
    }, { ownerOnly: true })
  }

  /** 子代理管理（方向五）：代码修改类任务派给子代理（云端 OpenAI 兼容模型） */
  _registerSubagentTools() {
    const sa = this.subagent
    if (!sa) return
    const fail = (err) => makeError(ERROR_CODES.TOOL_EXEC_FAILED, err?.message || String(err))
    const add = (name, description, properties, required, handler, extra = {}) => {
      this.local.set(name, {
        name,
        description,
        inputSchema: { type: 'object', properties, required, additionalProperties: true },
        exec: 'local',
        handler,
        ...extra,
      })
    }

    add('subagent.dispatch', '把「代码修改」类任务派给子代理（云端常驻 Codex 子代理，在独立 git worktree 里改代码）。日常任务自己做，不要派。异步执行：立即返回 taskId/status，不阻塞对话，可以继续和主人聊别的；完成后子代理会自动验收、自动合并并给主人发通知。参数：goal=任务目标；workdir=目标 git 仓库的云端绝对路径；acceptance=验收标准列表；context=补充上下文；profile=子代理档位（可选，默认 default）；origin=派单来源（可选，默认 manual）；waitSeconds=最多同步等待几秒（默认 8，0=不等待）。阶段闸门延后时返回 deferred/reason/hint；返回 quotaExhausted=true 说明子代理没额度/不可用：主人的需求（origin=manual）代码层会自动唤醒你亲自接管完成，你直接动手做完整即可；auto-evolve/selfcheck 等系统任务则自动停止、等额度恢复或次日再续。', {
      goal: { type: 'string', description: '任务目标（要改什么、为什么、完成标准）' },
      workdir: { type: 'string', description: '目标 git 仓库的云端绝对路径' },
      acceptance: { type: 'array', description: '验收标准列表（字符串数组）' },
      testCommand: { type: 'string', description: '自动验收时运行的测试命令（可选）' },
      context: { type: 'string', description: '补充上下文（可选）' },
      profile: { type: 'string', description: '子代理档位（可选，默认 default）' },
      origin: { type: 'string', description: '派单来源（可选，默认 manual；用于阶段顺序闸门）' },
      waitSeconds: { type: 'number', description: '最多同步等待几秒，默认 8，最大 60' },
    }, ['goal', 'workdir'], async (args, ctx) => {
      try { return JSON.stringify(await sa.dispatch(ctx.userId, args), null, 2) } catch (err) { throw fail(err) }
    }, { ownerOnly: true })

    add('subagent.status', '查看子代理任务状态。传 taskId 看单个任务（含日志尾部），不传则列出最近任务。', {
      taskId: { type: 'string', description: '子代理任务 ID（可选）' },
      limit: { type: 'number', description: '列表条数，默认 20' },
    }, [], async (args, ctx) => {
      try { return JSON.stringify(sa.status(ctx.userId, args.taskId, { limit: args.limit }), null, 2) } catch (err) { throw fail(err) }
    }, { ownerOnly: true })

    add('subagent.review', '验收子代理任务：对照验收标准给 verdict=pass 或 reject（reject 需 feedback，最多返工 2 次后自动失败）。', {
      taskId: { type: 'string', description: '子代理任务 ID' },
      verdict: { type: 'string', enum: ['pass', 'reject'], description: '验收结论' },
      feedback: { type: 'string', description: '验收意见（reject 时写清哪里没通过）' },
    }, ['taskId', 'verdict'], async (args, ctx) => {
      try { return JSON.stringify(await sa.review(ctx.userId, args.taskId, args), null, 2) } catch (err) { throw fail(err) }
    }, { ownerOnly: true })

    add('subagent.cancel', '取消子代理任务（排队中或执行中）。', {
      taskId: { type: 'string', description: '子代理任务 ID' },
      reason: { type: 'string', description: '取消原因（可选，默认记录为用户主动取消）' },
    }, ['taskId'], async (args, ctx) => {
      try { return JSON.stringify(sa.cancel(ctx.userId, args.taskId, { reason: args.reason }), null, 2) } catch (err) { throw fail(err) }
    }, { ownerOnly: true })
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

/**
 * 对话编排：一轮用户消息 → 模型 → 工具循环 → 落盘 → 事件
 *
 * 模块边界：
 *   - 模型调用：model.mjs
 *   - 工具执行：tools.mjs
 *   - 存储：session-store / memory-store
 *   - 事件：调用方注入 emit(userId, event, data)
 *
 * 同一会话串行执行，避免两个回合同时改上下文。
 */
import { ERROR_CODES, AppError, makeError, toAppError } from '../../packages/shared/errors.mjs'
import { newId, newTraceId } from '../../packages/shared/ids.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { buildSystemPrompt, buildTurnContext } from './prompt.mjs'
import { runSdkAgent } from './agent-sdk.mjs'
import { createModelClient } from './model.mjs'
import { estimateContextUsage, configuredContextWindow, resolveContextWindow, DEFAULT_CONTEXT_WINDOW } from './context-store.mjs'
import { appDir } from './paths.mjs'
import { splitVoiceText, synthesizeSpeech, isSpeechConfigured } from './speech.mjs'
import { understandImage, transcribeAudio, isCapabilityConfigured } from './multimodal.mjs'
import { videoUnderstandingAvailable, understandVideoFile } from './video-understanding.mjs'
import { kindOfFile } from './media-type.mjs'
import { applyMoodDelta, prepareState, readState } from './state.mjs'
import { judgeMoodDelta } from './mood-judge.mjs'
import { formatUserContextLine } from './user-context.mjs'

/** 模型输出只有 [SILENT] 控制标记 / 空文本 → 视为静默跳过（定时任务/确认回合用） */
function isSilentText(text) {
  const raw = String(text || '').trim()
  if (!raw) return true
  const stripped = raw.replace(/\[SILENT(:[^\]]*)?\]/gi, '').replace(/[「」"'\s]/g, '')
  return !stripped
}

const MAX_TOOL_RESULT_CHARS = 6000

/** 内部触发的回合（定时任务 / 任务系统 / 设备事件）：输入是指令而不是用户说的话，不写入会话消息流 */
const INTERNAL_TURN_CHANNELS = new Set(['scheduler', 'task', 'device-event'])

/** 内部回合的输入不落会话：临时消息对象只用于事件广播（聊天里不显示、不算用户活跃、不参与压缩） */
function ephemeralUserMessage({ text, messageId = null, sourceDevice = null, channel = '', seq = 0 }) {
  return {
    id: newId('msg'),
    messageId: messageId || null,
    seq,
    type: 'user',
    role: 'user',
    text: String(text || ''),
    attachments: [],
    sourceDevice: sourceDevice || null,
    toolCallId: null,
    toolName: null,
    meta: { internal: true, channel },
    timestamp: new Date().toISOString(),
  }
}

function safeJson(value, max = MAX_TOOL_RESULT_CHARS) {
  let text
  try { text = typeof value === 'string' ? value : JSON.stringify(value) } catch { text = String(value) }
  return text.length > max ? text.slice(0, max) + `\n…[已截断，共 ${text.length} 字]` : text
}

function toModelMessages(messages) {
  const out = []
  for (const m of messages) {
    if (m.type === 'system') continue
    if (m.type === 'tool') {
      out.push({ role: 'tool', toolCallId: m.toolCallId, name: m.toolName, content: m.text })
      continue
    }
    if (m.type === 'assistant') {
      out.push({
        role: 'assistant',
        content: m.text,
        toolCalls: m.meta?.toolCalls || [],
      })
      continue
    }
    out.push({ role: 'user', content: m.text })
  }
  return out
}

function chunkText(text, size = 120) {
  const chunks = []
  for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size))
  return chunks
}

/**
 * 流式输出时过滤记忆标签：把 [MEMORY:type:content] 拦住不外发（口径与 MemoryStore.extractTags 一致）。
 * 可能是标签开头的尾部片段先缓存；未闭合的片段在流结束 flush 时原样吐出。
 */
function createMemoryTagFilter(emit) {
  const OPEN = '[MEMORY:'
  let pending = ''
  function drain(flush) {
    let out = ''
    while (pending.length) {
      const start = pending.indexOf(OPEN)
      if (start < 0) {
        if (flush) { out += pending; pending = ''; break }
        let keep = 0
        const maxKeep = Math.min(pending.length, OPEN.length - 1)
        for (let n = maxKeep; n >= 1; n--) {
          if (OPEN.startsWith(pending.slice(pending.length - n))) { keep = n; break }
        }
        out += pending.slice(0, pending.length - keep)
        pending = pending.slice(pending.length - keep)
        break
      }
      out += pending.slice(0, start)
      const end = pending.indexOf(']', start + OPEN.length)
      if (end < 0) {
        if (flush) { out += pending; pending = ''; break }
        pending = pending.slice(start)
        break
      }
      const inner = pending.slice(start + OPEN.length, end)
      if (/^(preference|session_summary|fact|project_file|schedule):/.test(inner)) {
        pending = pending.slice(end + 1)
      } else {
        out += OPEN
        pending = pending.slice(start + OPEN.length)
      }
    }
    if (out) emit(out)
  }
  return {
    push(delta) { pending += delta; drain(false) },
    flush() { drain(true) },
  }
}

const COMPACT_SYSTEM_PROMPT = `你是对话压缩助手。把给出的对话压缩成一段紧凑的中文交接摘要，供后续对话继续使用：
- 保留用户身份 / 偏好 / 关键事实、已做的决定、未完成的待办、重要文件路径或数字
- 去掉寒暄和重复内容；不要编造对话里没有的信息
- 直接输出摘要正文，不要加标题和客套`

const COMPACT_TRANSCRIPT_MAX_CHARS = 30000

function compactResponseDiagnostics(result) {
  const raw = result?.raw || {}
  const content = Array.isArray(raw.content)
    ? raw.content
    : raw.choices?.[0]?.message?.content
  const contentTypes = Array.isArray(content)
    ? content.map((block) => block?.type || typeof block).join(',')
    : typeof content
  const stopReason = raw.stop_reason ?? raw.choices?.[0]?.finish_reason ?? 'unknown'
  const outputTokens = result?.usage?.output ?? raw.usage?.output_tokens ?? raw.usage?.completion_tokens ?? 0
  return { stopReason, contentTypes, outputTokens }
}

function buildCompactTranscript(rows) {
  const lines = rows.map((m) => `${m.type === 'user' ? '用户' : 'AI'}：${String(m.text || '').trim()}`)
  let text = lines.join('\n')
  if (text.length > COMPACT_TRANSCRIPT_MAX_CHARS) {
    text = `…（更早内容已省略）\n${text.slice(-COMPACT_TRANSCRIPT_MAX_CHARS)}`
  }
  return text
}

export class ConversationService {
  constructor({ config, root, dataDir, sessions, memory, model, modelStore = null, contextStore = null, files = null, tools, devices, runStore, approvals, usageStore, emit, getUserRole = null, scheduleStore = null }) {
    this.config = config
    this.root = root
    this.dataDir = dataDir
    this.sessions = sessions
    this.memory = memory
    this.model = model
    this.modelStore = modelStore
    this.contextStore = contextStore
    this.files = files
    this.tools = tools
    this.devices = devices
    this.runStore = runStore || null
    this.approvals = approvals || null
    this.usageStore = usageStore || null
    this.emit = emit || (() => {})
    this.getUserRole = typeof getUserRole === 'function' ? getUserRole : () => 'user'
    this.scheduleStore = scheduleStore
    this.queues = new Map()
    this.compactInFlight = new Map()
    this.activeRuns = new Map() // runId -> { controller, userId, sessionId }
  }

  /** 每轮注入的内部状态（心情状态机）+ 主人状态（位置/活动/可打扰） */
  _turnContext(userId, sessionId, { isChat = true, now = new Date() } = {}) {
    let recentAssistant = []
    try {
      recentAssistant = this.sessions.history(userId, sessionId, { limit: 10 })
        .filter((m) => m.type === 'assistant' && m.text)
        .slice(-3)
        .map((m) => m.text)
    } catch {}
    let stateLine = ''
    try {
      stateLine = prepareState(this.dataDir, userId, { isChat, now, recentAssistant }).line.trim()
    } catch (err) {
      console.warn('[state] prepareState failed:', err?.message || err)
    }
    let userContextLine = ''
    try {
      let schedules = []
      if (this.scheduleStore) schedules = this.scheduleStore.list(userId, { includeDone: true, includeCancelled: true })
      userContextLine = formatUserContextLine(this.dataDir, userId, { now, schedules }).trim()
    } catch (err) {
      console.warn('[user-context] format failed:', err?.message || err)
    }
    return { stateLine, userContextLine }
  }

  /**
   * 会话级记忆快照：同一会话（压缩前）复用同一份记忆渲染结果。
   * 记忆写入若每回合重新渲染，会改动 system prompt 文本，导致上游 prompt 前缀缓存全断；
   * 这里按会话冻结，压缩/换挡（compactedSeq / handoffAt 变化）后再刷新。
   */
  _memoryTextForTurn(userId, sessionId) {
    const maxChars = Math.floor(this.config.agent.maxContextChars * 0.04)
    const meta = this.sessions.get(userId, sessionId)
    const stamp = `${Number(meta.compactedSeq) || 0}|${meta.handoffAt || ''}|${maxChars}`
    const snap = meta.memorySnapshot
    if (snap && snap.stamp === stamp && typeof snap.text === 'string') return snap.text
    const text = this.memory.render(userId, { maxChars })
    try {
      this.sessions.updateMeta(userId, sessionId, {
        memorySnapshot: { text, stamp, at: new Date().toISOString() },
      })
    } catch {}
    return text
  }

  cancelRun(userId, runId) {
    const active = this.activeRuns.get(runId)
    if (!active || active.userId !== userId) return false
    active.controller.abort(new Error('USER_CANCELLED'))
    return true
  }

  activeCount() {
    return this.activeRuns.size
  }

  /** 当前用户在执行的回合（同一会话串行，最多一个）：协议适配层查「进行中」状态与打断用 */
  activeRun(userId) {
    for (const [runId, active] of this.activeRuns) {
      if (active.userId === userId) {
        return {
          runId,
          sessionId: active.sessionId,
          startedAt: active.startedAt,
          instruction: active.instruction,
        }
      }
    }
    return null
  }

  getActiveRun(userId, runId) {
    const active = this.activeRuns.get(runId)
    if (!active || active.userId !== userId) return null
    return {
      runId,
      userId,
      sessionId: active.sessionId,
      instruction: active.instruction,
      startedAt: active.startedAt,
    }
  }

  onRunFinished(runId, callback) {
    const active = this.activeRuns.get(runId)
    if (!active) return false
    active.onFinish.add(callback)
    return true
  }

  /** 插话：在下一个步骤边界注入，不打断当前模型/工具调用。 */
  instructRun(userId, runId, text) {
    const active = this.activeRuns.get(runId)
    if (!active || active.userId !== userId) return false
    const value = String(text || '').trim()
    if (!value) return false
    if (active.instructionQueue.length >= 2) return false
    active.instructionQueue.push(value)
    return true
  }

  _drainInstructions(userId, runId, sessionId, modelMessages) {
    const active = this.activeRuns.get(runId)
    if (!active?.instructionQueue.length) return 0
    const items = active.instructionQueue.splice(0)
    for (const text of items) {
      this.sessions.append(userId, sessionId, {
        type: 'user',
        role: 'user',
        text,
        meta: { steering: true, runId },
      })
      modelMessages.push({ role: 'user', content: text })
      this.emit(userId, 'run.instructed', { runId, sessionId, text })
    }
    return items.length
  }

  _notifyRunFinished(runId, payload) {
    const active = this.activeRuns.get(runId)
    if (!active) return
    for (const callback of active.onFinish) {
      try { callback(payload) } catch {}
    }
  }

  runTurn(input) {
    const sessionId = input.sessionId || 'default'
    const key = `${input.userId}:${sessionId}`
    const prev = this.queues.get(key) || Promise.resolve()
    const current = prev
      .catch(() => {})
      .then(() => this._runTurn({ ...input, sessionId }))
    this.queues.set(key, current)
    current.finally(() => {
      if (this.queues.get(key) === current) this.queues.delete(key)
    }).catch(() => {})
    return current
  }

  /**
   * 本回合使用的对话模型运行时：
   *   - 用户自己配置的 chat 模型（启用、带 Key、优先级最高）优先
   *   - 没有时：owner / maintainer / main 回退全局 config.model；其他用户提示去 App 设置里配置
   * 引擎按模型自适应：SDK 引擎只在模型是 Anthropic 兼容时走 SDK，其余走自定义工具循环
   */
  _resolveChatRuntime(userId) {
    const base = this.config
    let userModel = null
    try { userModel = this.modelStore ? this.modelStore.resolveChat(userId) : null } catch {}
    if (!userModel) {
      const role = this.getUserRole(userId)
      const canUseGlobal = role === 'owner' || role === 'maintainer' || role === 'main'
      if (!canUseGlobal) {
        const hasConfig = !!this.modelStore?.list(userId).some((m) => m.capability === 'chat' && m.enabled !== false)
        const message = hasConfig
          ? '你的对话模型还没有配置 API Key，请在 App 设置 → 模型与能力里补上。'
          : '当前账号还没有配置对话模型 API，请在 App 设置 → 模型与能力里添加自己的模型。'
        const fail = async () => { throw makeError(ERROR_CODES.MODEL_PROVIDER_ERROR, message) }
        return {
          engine: 'custom',
          config: base,
          contextWindow: 0,
          client: { id: 'unconfigured', complete: fail, stream: fail },
        }
      }
    }
    const modelCfg = userModel
      ? {
          ...base.model,
          provider: userModel.provider || 'anthropic',
          baseUrl: userModel.baseUrl || '',
          model: userModel.model || '',
          apiKey: userModel.apiKey || '',
        }
      : { ...base.model }
    const config = userModel ? { ...base, model: modelCfg } : base
    const contextWindow = Number(userModel?.contextWindow) || 0
    if (base.agent.engine !== 'custom' && modelCfg.provider === 'anthropic') {
      return { engine: 'sdk', config, contextWindow }
    }
    const client = userModel ? createModelClient(config) : this.model
    return { engine: 'custom', config, client, contextWindow }
  }

  async _runTurn(input) {
    const runtime = this._resolveChatRuntime(input.userId)
    if (runtime.engine === 'sdk') return this._runSdkTurn(input, runtime)
    return this._runCustomTurn(input, runtime)
  }

  /**
   * 手动压缩上下文：把当前会话已有对话压成一段交接摘要，下一回合起旧消息不再进入模型上下文
   * （聊天记录保留，只是不再发给模型）；SDK 换新会话并带上摘要。
   */
  /**
   * 上下文占用超过阈值（agent.autoCompactPercent）时，回合结束后自动压缩一次：
   * 生成交接摘要、换新 SDK 会话，把上下文从几十万压回两万以内。
   */
  _maybeAutoCompact(userId, sessionId, context) {
    const pct = Number(this.config.agent?.autoCompactPercent)
    if (!pct || pct <= 0) return
    if (!context || Number(context.percentage) < pct || context.pendingCompact) return
    if (this._autoCompacting) return
    this._autoCompacting = true
    setTimeout(() => {
      this.compactSession(userId, sessionId)
        .then((r) => { if (r?.ok) this.emit(userId, 'context.updated', { sessionId, context: r.context || null }) })
        .catch(() => {})
        .finally(() => { this._autoCompacting = false })
    }, 300)
  }

  compactSession(userId, sessionId = 'default') {
    const key = JSON.stringify([userId, sessionId])
    const inFlight = this.compactInFlight.get(key)
    if (inFlight) return inFlight
    const current = this._compactSession(userId, sessionId)
    this.compactInFlight.set(key, current)
    current.finally(() => {
      if (this.compactInFlight.get(key) === current) this.compactInFlight.delete(key)
    }).catch(() => {})
    return current
  }

  async _compactSession(userId, sessionId) {
    const startedAt = Date.now()
    const meta = this.sessions.get(userId, sessionId)
    const compactedSeq = Number(meta.compactedSeq) || 0
    const rows = this.sessions.history(userId, sessionId, { limit: 0 })
      .filter((m) => (m.type === 'user' || m.type === 'assistant') && m.seq > compactedSeq && String(m.text || '').trim())
    if (rows.length < 2) return { ok: false, error: '没有可压缩的内容（消息太少，或已经处理过了）' }
    const runtime = this._resolveChatRuntime(userId)
    // SDK 引擎的 runtime 没有 client：压缩用统一模型客户端（anthropic 适配器）
    const client = runtime.client || createModelClient(runtime.config || this.config)
    const compactMaxTokens = Math.max(8192, Number(runtime.config?.model?.maxTokens) || 0)
    const summaryMaxChars = Math.min(20000, Math.floor(compactMaxTokens * 3))
    let summaryText = ''
    let lastResult = null
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        lastResult = await client.complete({
          system: COMPACT_SYSTEM_PROMPT,
          messages: [{ role: 'user', content: buildCompactTranscript(rows) }],
          tools: [],
          signal: AbortSignal.timeout(Math.max(5000, Number(this.config.agent.modelTimeoutMs) || 120000)),
          maxTokens: compactMaxTokens,
        })
        summaryText = String(lastResult?.text || '').trim()
        if (summaryText) break
      }
    } catch (err) {
      const diagnostics = compactResponseDiagnostics(lastResult)
      const layer = err?.code === ERROR_CODES.MODEL_TIMEOUT ? 'model' : 'service'
      console.warn(`[compact] model call failed: userId=${userId} sessionId=${sessionId} elapsed_ms=${Date.now() - startedAt} timeout_layer=${layer} stop_reason=${diagnostics.stopReason} content_types=${diagnostics.contentTypes} output_tokens=${diagnostics.outputTokens} error=${err?.message || 'unknown'}`)
      return { ok: false, error: `压缩失败：${err?.message || '模型调用失败'}` }
    }
    if (!summaryText) {
      const diagnostics = compactResponseDiagnostics(lastResult)
      console.warn(`[compact] empty summary after retry: userId=${userId} sessionId=${sessionId} elapsed_ms=${Date.now() - startedAt} stop_reason=${diagnostics.stopReason} content_types=${diagnostics.contentTypes} output_tokens=${diagnostics.outputTokens}`)
      return { ok: false, error: '模型没有返回摘要' }
    }
    if (summaryText.length > summaryMaxChars) {
      summaryText = `${summaryText.slice(0, summaryMaxChars - 1)}…`
    }
    const lastSeq = rows[rows.length - 1].seq
    this.sessions.updateMeta(userId, sessionId, {
      handoff: summaryText,
      compactedSeq: lastSeq,
      handoffAt: new Date().toISOString(),
      agentSessionId: null, // 下一回合换新 Agent 会话（SDK 不再 resume 旧会话）
    })
    let context = null
    if (this.contextStore) {
      context = this.contextStore.markCompacted(userId, sessionId, { handoffChars: summaryText.length })
      if (context) this.emit(userId, 'context.updated', { sessionId, context })
    }
    console.info(`[compact] persisted: userId=${userId} sessionId=${sessionId} compacted_upto=${lastSeq} elapsed_ms=${Date.now() - startedAt}`)
    return { ok: true, partial: false, compactedUpto: lastSeq, context }
  }

  _judgeMoodAfterTurn({ userId, userText, assistantText, runtime }) {
    void (async () => {
      try {
        const client = runtime.client || createModelClient(runtime.config || this.config)
        const currentMood = readState(this.dataDir, userId).mood
        const result = await judgeMoodDelta({ client, userText, assistantText, currentMood })
        if (result && result.delta !== 0) {
          applyMoodDelta(this.dataDir, userId, result.delta, result.reason)
        }
      } catch {
        // 心情结算是后台辅助功能，不能影响对话收尾。
      }
    })()
  }

  /** 写入本回合上下文快照并推送 context.updated（App 上下文彩条实时刷新） */
  _saveCustomContext(userId, sessionId, runtime, { systemChars, memoryChars, toolChars, messageChars, totalTokens }) {
    if (!this.contextStore) return null
    const configured = configuredContextWindow(runtime?.contextWindow, this.config.model?.contextWindow)
    const usage = estimateContextUsage({
      totalTokens,
      systemChars,
      memoryChars,
      toolChars,
      messageChars,
      maxTokens: configured || DEFAULT_CONTEXT_WINDOW,
    })
    const saved = this.contextStore.write(userId, sessionId, usage)
    if (saved) this.emit(userId, 'context.updated', { sessionId, context: saved })
    return saved
  }

  _appSettings(userId) {
    try {
      return JSON.parse(fs.readFileSync(path.join(appDir(this.dataDir, userId), 'settings.json'), 'utf8')) || {}
    } catch {
      return {}
    }
  }

  /** App 设置 → 语音回复开关 */
  _voiceReplyEnabled(userId) {
    return !!this._appSettings(userId).voiceReply
  }

  /**
   * 入站附件多模态预处理：图片 → 图片理解，语音 → 转写，拼成给模型看的文字说明。
   * 附件 kind 以 MIME 为准、文件名兜底（旧上传记录 kind 可能是 file）。
   * 未配置对应能力或调用失败时不抛错，返回一句说明，由模型如实告知主人。
   */
  async _describeAttachments(userId, attachments, text = '') {
    const list = Array.isArray(attachments) ? attachments : []
    if (!list.length || !this.files) return ''
    const notes = []
    for (const att of list) {
      const entry = this.files.get(userId, att.id || att.mediaId)
      if (!entry) continue
      const name = att.fileName || entry.name || '附件'
      const mime = att.mime || entry.mime || ''
      const declared = String(att.kind || '')
      let kind = kindOfFile(mime, name)
      if (kind === 'file' && ['image', 'audio', 'video'].includes(declared)) kind = declared
      if (kind !== 'image' && kind !== 'audio' && kind !== 'video') continue
      let buffer
      try { buffer = fs.readFileSync(entry.path) } catch { continue }
      const fileId = entry.id || att.id || att.mediaId || ''
      if (kind === 'image') {
        if (!isCapabilityConfigured(this.config, 'imageUnderstanding')) {
          notes.push(`[用户发来图片「${name}」（文件ID：${fileId}）：服务端未配置图片理解能力，无法看到图片内容]`)
          continue
        }
        try {
          const prompt = String(text || '').trim() || '请描述这张图片的内容。'
          const res = await understandImage(this.config, { buffer, mime, prompt })
          notes.push(`[用户发来图片「${name}」（文件ID：${fileId}），图片理解结果]\n${res.text}`)
        } catch (err) {
          notes.push(`[用户发来图片「${name}」（文件ID：${fileId}），图片理解失败：${err.message || err}]`)
        }
      } else if (kind === 'audio') {
        if (!isCapabilityConfigured(this.config, 'speechUnderstanding')) {
          notes.push(`[用户发来语音「${name}」：服务端未配置语音理解能力，无法转写语音内容]`)
          continue
        }
        try {
          const res = await transcribeAudio(this.config, { buffer, fileName: name, mime })
          notes.push(`[用户发来语音「${name}」，转写结果]\n${res.text || '（没有听出内容）'}`)
        } catch (err) {
          notes.push(`[用户发来语音「${name}」，语音转写失败：${err.message || err}]`)
        }
      } else if (kind === 'video') {
        if (!videoUnderstandingAvailable()) {
          notes.push(`[用户发来视频「${name}」（文件ID：${fileId}）：服务端未安装 ffmpeg，无法抽帧理解视频画面；可调用 video_understand 或告知用户]`)
        } else if (!isCapabilityConfigured(this.config, 'videoUnderstanding')) {
          notes.push(`[用户发来视频「${name}」（文件ID：${fileId}）：服务端未配置视频理解模型，无法看到视频画面]`)
        } else {
          try {
            const question = String(text || '').trim()
              ? `用户在这条消息里说：「${String(text).trim().slice(0, 200)}」。请结合这句话描述视频画面内容与关键变化。`
              : ''
            const res = await understandVideoFile({
              config: this.config,
              dataDir: this.dataDir,
              userId,
              filePath: entry.path,
              question,
              frames: 8,
            })
            notes.push(`[用户发来视频「${name}」（文件ID：${fileId}），视频理解结果：时长 ${Math.round(res.meta.duration || 0)} 秒，抽帧 ${res.frames.length} 张]\n${res.analysis}`)
          } catch (err) {
            notes.push(`[用户发来视频「${name}」（文件ID：${fileId}），视频理解失败：${err.message || err}；可调用 video_understand 重试]`)
          }
        }
      }
    }
    return notes.join('\n\n')
  }

  /**
   * 工具生成的媒体（图片 / 语音 / 视频）发给用户：每条媒体单独落一条带附件的助手消息，并推 media.delivered。
   * 与语音回复同构：历史里是附件消息，在线时 v1-ws 转成 file 事件让 App 直接展示。
   */
  async _deliverGeneratedMedia(userId, sessionId, mediaList, { runId = null } = {}) {
    const items = Array.isArray(mediaList) ? mediaList : []
    for (const att of items) {
      if (!att || !att.id) continue
      const message = this.sessions.append(userId, sessionId, {
        type: 'assistant',
        role: 'assistant',
        text: '',
        attachments: [att],
        meta: { generatedMedia: true, runId },
      })
      this.emit(userId, 'media.delivered', {
        sessionId,
        messageId: message.id,
        attachment: att,
        timestamp: message.timestamp,
      })
    }
  }

  /**
   * 语音回复：把 <voice> 口语段合成为音频 → 存文件库 → 作为一条带音频附件的助手消息落盘 → 推送 voice.reply。
   * 合成失败或未配置语音合成时静默降级（只发文字）。
   */
  async _deliverVoiceReply(userId, sessionId, voiceText) {
    const text = String(voiceText || '').trim()
    if (!text) return null
    if (!this.files || !isSpeechConfigured(this.config)) return null
    try {
      const speech = await synthesizeSpeech(this.config, text)
      const d = new Date()
      const pad = (n) => String(n).padStart(2, '0')
      const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
      const fileName = `语音回复_${stamp}.${speech.format === 'mp3' ? 'mp3' : 'wav'}`
      const entry = this.files.saveInbound(userId, { name: fileName, buffer: speech.buffer, kind: 'voice_reply' })
      const attachment = { id: entry.id, mediaId: entry.id, fileName: entry.name, mime: speech.mimeType, size: entry.size, kind: 'audio' }
      const message = this.sessions.append(userId, sessionId, {
        type: 'assistant',
        role: 'assistant',
        text: '',
        attachments: [attachment],
        meta: { voiceReply: true },
      })
      this.emit(userId, 'voice.reply', { sessionId, messageId: message.id, attachment, timestamp: message.timestamp })
      return attachment
    } catch (err) {
      console.warn('[voice] 语音回复合成失败：', err?.message || err)
      return null
    }
  }

  async _runCustomTurn({ userId, sessionId, text, messageId, sourceDevice, channel = 'client', attachments = [] }, runtime) {
    const runRecord = this.runStore
      ? this.runStore.create(userId, {
        sessionId,
        source: channel === 'scheduler' ? 'cron' : channel === 'task' ? 'task' : 'chat',
        instruction: text,
      })
      : { runId: newId('run') }
    const runId = runRecord.runId
    const traceId = newTraceId()
    const startedAt = Date.now()
    const meta = this.sessions.get(userId, sessionId)
    const compactedSeq = Number(meta.compactedSeq) || 0
    const handoff = String(meta.handoff || '')
    const voiceReplyOn = this._voiceReplyEnabled(userId)
    const interactiveChannel = channel === 'app' || channel === 'client'
    let voiceText = ''
    const mediaOut = [] // 工具生成的媒体（图片/语音/视频），回合结束后作为附件消息发给用户
    const ctxInfo = this._turnContext(userId, sessionId, { isChat: interactiveChannel })

    const userMessage = INTERNAL_TURN_CHANNELS.has(channel)
      ? ephemeralUserMessage({ text, messageId, sourceDevice, channel, seq: meta.seq || 0 })
      : this.sessions.append(userId, sessionId, {
        type: 'user',
        role: 'user',
        text: String(text || ''),
        messageId: messageId || null,
        sourceDevice: sourceDevice || null,
        attachments: Array.isArray(attachments) ? attachments : [],
      })

    this.emit(userId, 'turn.started', {
      runId,
      traceId,
      sessionId,
      message: userMessage,
    })

    const controller = new AbortController()
    this.activeRuns.set(runId, {
      controller,
      userId,
      sessionId,
      instruction: text,
      startedAt,
      onFinish: new Set(),
      instructionQueue: [],
    })
    const turnTimer = setTimeout(() => controller.abort(new Error('TURN_TIMEOUT')), this.config.agent.turnTimeoutMs)
    turnTimer.unref?.()

    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    let toolCallCount = 0
    let finalText = ''
    let lastAssistant = null
    let lastSystem = ''
    let lastCallContextTokens = 0

    try {
      const history = this.sessions.history(userId, sessionId, {
        limit: this.config.agent.maxHistoryMessages,
      }).filter((m) => m.seq > compactedSeq)
      const modelMessages = toModelMessages(history)
      const attachmentNotes = await this._describeAttachments(userId, attachments, text)
      if (attachmentNotes) {
        for (let i = modelMessages.length - 1; i >= 0; i -= 1) {
          if (modelMessages[i].role === 'user') {
            const prev = modelMessages[i].content ? `${modelMessages[i].content}\n\n` : ''
            modelMessages[i] = { ...modelMessages[i], content: `${prev}${attachmentNotes}` }
            break
          }
        }
      }
      const memoryText = this._memoryTextForTurn(userId, sessionId)
      const turnRole = this.getUserRole(userId)
      const toolHints = this.tools.hints(userId, turnRole)
      const devicesSnap = this.devices.snapshot(userId)
      const toolChars = JSON.stringify(this.tools.schemas({ userId, role: turnRole }) || []).length
      const handoffSuffix = handoff ? `\n\n## 之前对话的压缩摘要\n${handoff}` : ''

      // 每回合动态上下文（时间/渠道/设备/主人状态/内部状态）拼在本回合用户消息前面，
      // 不进 system prompt —— system prompt 保持跨轮稳定，prompt 前缀缓存才命得中。
      const turnContext = buildTurnContext({
        userId,
        channel,
        devices: devicesSnap,
        stateLine: ctxInfo.stateLine,
        userContextLine: ctxInfo.userContextLine,
      })
      for (let i = modelMessages.length - 1; i >= 0; i -= 1) {
        if (modelMessages[i].role === 'user') {
          const prev = modelMessages[i].content || ''
          // Give the model an explicit boundary so dynamic metadata cannot be
          // mistaken for part of the user's request.
          modelMessages[i] = { ...modelMessages[i], content: `${turnContext}\n\n## 用户消息\n${prev}` }
          break
        }
      }

      while (toolCallCount <= this.config.agent.maxToolCalls) {
        if (controller.signal.aborted) throw makeError(ERROR_CODES.RUN_INTERRUPTED, '回合已中断')
        this._drainInstructions(userId, runId, sessionId, modelMessages)

        const system = buildSystemPrompt({
          root: this.root,
          dataDir: this.dataDir,
          userId,
          memoryText,
          toolHints,
          voiceReply: voiceReplyOn,
        }) + handoffSuffix
        lastSystem = system

        const llmStep = this.runStore?.addStep(userId, runId, {
          type: 'llm',
          name: runtime.client.id || 'model',
          status: 'running',
        })
        let result
        let streamedDelta = false
        try {
          const useStream = runtime.config.model?.stream !== false && typeof runtime.client.stream === 'function'
          if (useStream) {
            const tagFilter = createMemoryTagFilter((chunk) => {
              if (!chunk) return
              streamedDelta = true
              this.emit(userId, 'text.delta', { runId, sessionId, text: chunk })
            })
            try {
              result = await runtime.client.stream({
                system,
                messages: modelMessages,
                tools: this.tools.schemas({ userId, role: turnRole }),
                signal: controller.signal,
                onDelta: (delta) => tagFilter.push(delta),
              })
            } finally {
              tagFilter.flush()
            }
          } else {
            result = await runtime.client.complete({
              system,
              messages: modelMessages,
              tools: this.tools.schemas({ userId, role: turnRole }),
              signal: controller.signal,
            })
          }
          this.runStore?.finishStep(userId, runId, llmStep?.stepId, {
            status: 'ok',
            resultSummary: `in=${result.usage?.input || 0} out=${result.usage?.output || 0} tools=${result.toolCalls?.length || 0}`,
          })
        } catch (err) {
          this.runStore?.finishStep(userId, runId, llmStep?.stepId, {
            status: 'failed',
            resultSummary: err?.message || 'model failed',
          })
          throw err
        }
        usage.input += result.usage?.input || 0
        usage.output += result.usage?.output || 0
        usage.cacheRead += result.usage?.cacheRead || 0
        usage.cacheWrite += result.usage?.cacheWrite || 0
        lastCallContextTokens = (Number(result.usage?.input) || 0)
          + (Number(result.usage?.cacheRead) || 0)
          + (Number(result.usage?.cacheWrite) || 0)
          + (Number(result.usage?.output) || 0)

        const cleaned = this.memory.ingestTags(userId, result.text || '', { sessionId, runId })
        // 内部回合（定时任务 / 任务系统 / 设备事件）输出只有 [SILENT] 时不写进消息流、也不流式推送
        const textOut = INTERNAL_TURN_CHANNELS.has(channel) && isSilentText(cleaned.text) ? '' : cleaned.text
        if (textOut) {
          finalText = textOut
          if (!streamedDelta) {
            for (const chunk of chunkText(textOut)) {
              this.emit(userId, 'text.delta', { runId, sessionId, text: chunk })
            }
          }
        }

        if (result.toolCalls?.length) {
          lastAssistant = this.sessions.append(userId, sessionId, {
            type: 'assistant',
            role: 'assistant',
            text: textOut,
            meta: {
              runId,
              toolCalls: result.toolCalls,
              usage: { ...usage },
            },
          })
          modelMessages.push({
            role: 'assistant',
            content: textOut,
            toolCalls: result.toolCalls,
          })

          for (const call of result.toolCalls) {
            toolCallCount += 1
            if (toolCallCount > this.config.agent.maxToolCalls) {
              throw makeError(ERROR_CODES.RUN_LIMIT_EXCEEDED, '工具调用次数超过上限', {
                details: { maxToolCalls: this.config.agent.maxToolCalls },
              })
            }
            this.emit(userId, 'tool.call', {
              runId,
              sessionId,
              callId: call.id,
              name: call.name,
              args: call.args || {},
            })

            const toolStep = this.runStore?.addStep(userId, runId, {
              type: 'tool',
              name: call.name,
              status: 'running',
              idempotent: false,
            })
            let toolResult
            try {
              const approvalTools = this.config.agent.requireApprovalTools || []
              const needsApproval = approvalTools.includes(call.name) || this.tools.requiresApproval?.(call.name)
              // 同一用户对同一工具审批同意过一次后免审批
              const alreadyApproved = !!needsApproval && !!this.approvals?.isToolApproved?.(userId, call.name)
              if (this.approvals && needsApproval && !alreadyApproved) {
                const approvalStep = this.runStore?.addStep(userId, runId, {
                  type: 'approval',
                  name: call.name,
                  status: 'running',
                })
                const { approval, wait } = this.approvals.create({
                  userId,
                  runId,
                  tool: call.name,
                  args: call.args || {},
                })
                this.emit(userId, 'approval.request', {
                  runId,
                  sessionId,
                  callId: call.id,
                  approval,
                })
                const decision = await wait
                this.runStore?.finishStep(userId, runId, approvalStep?.stepId, {
                  status: decision.approved ? 'ok' : 'failed',
                  resultSummary: decision.reason,
                })
                if (!decision.approved) {
                  throw makeError(ERROR_CODES.TOOL_DENIED, `工具审批未通过：${decision.reason}`, {
                    details: { tool: call.name, approvalId: approval.approvalId },
                  })
                }
              }

              toolResult = await this.tools.execute(call.name, call.args || {}, {
                userId,
                role: this.getUserRole(userId),
                sessionId,
                sourceDevice,
                defaultDeviceId: meta.defaultDeviceId || null,
                messageId,
                runId,
                media: mediaOut,
              })
              this.runStore?.finishStep(userId, runId, toolStep?.stepId, {
                status: 'ok',
                resultSummary: safeJson(toolResult.data).slice(0, 1000),
              })
              const summary = safeJson(toolResult.data)
              this.sessions.append(userId, sessionId, {
                type: 'tool',
                role: 'tool',
                text: summary,
                toolCallId: call.id,
                toolName: call.name,
                meta: { runId },
              })
              modelMessages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: summary })
              this.emit(userId, 'tool.result', {
                runId,
                sessionId,
                callId: call.id,
                name: call.name,
                ok: true,
                summary: summary.slice(0, 500),
              })
            } catch (err) {
              const appErr = toAppError(err)
              this.runStore?.finishStep(userId, runId, toolStep?.stepId, {
                status: 'failed',
                resultSummary: `${appErr.code}: ${appErr.message}`,
              })
              const summary = `${appErr.code}: ${appErr.message}`
              this.sessions.append(userId, sessionId, {
                type: 'tool',
                role: 'tool',
                text: summary,
                toolCallId: call.id,
                toolName: call.name,
                meta: { runId, error: appErr.toJSON(traceId) },
              })
              modelMessages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: summary })
              this.emit(userId, 'tool.result', {
                runId,
                sessionId,
                callId: call.id,
                name: call.name,
                ok: false,
                error: appErr.toJSON(traceId),
              })
            }
          }
          continue
        }

        // 无工具调用：落盘回复；若期间收到插话，继续下一轮
        // 语音回复开启时：<voice> 口语段只进语音条（voiceText），正文只保留标签外的内容
        const split = splitVoiceText(textOut, { hideVoice: voiceReplyOn })
        const displayText = split.text
        voiceText = split.voiceText
        finalText = displayText
        if (displayText && (!lastAssistant || textOut)) {
          lastAssistant = this.sessions.append(userId, sessionId, {
            type: 'assistant',
            role: 'assistant',
            text: displayText,
            meta: { runId, usage: { ...usage } },
          })
          modelMessages.push({ role: 'assistant', content: displayText })
        }
        if (this._drainInstructions(userId, runId, sessionId, modelMessages) > 0) {
          continue
        }
        break
      }

      if (toolCallCount > this.config.agent.maxToolCalls) {
        throw makeError(ERROR_CODES.RUN_LIMIT_EXCEEDED, '工具调用次数超过上限')
      }

      if (interactiveChannel && String(finalText || '').trim()) {
        this._judgeMoodAfterTurn({ userId, userText: text, assistantText: finalText, runtime })
      }

      const finished = {
        runId,
        sessionId,
        message: lastAssistant,
        usage,
        elapsedMs: Date.now() - startedAt,
        toolCalls: toolCallCount,
      }
      const customCtx = this._saveCustomContext(userId, sessionId, runtime, {
        systemChars: lastSystem.length,
        memoryChars: memoryText.length,
        toolChars,
        messageChars: modelMessages.reduce((sum, m) => {
          const content = m.content
          return sum + (typeof content === 'string' ? content.length : JSON.stringify(content || '').length)
        }, 0),
        totalTokens: lastCallContextTokens,
      })
      this._maybeAutoCompact(userId, sessionId, customCtx)
      this.runStore?.finish(userId, runId, 'completed')
      this.usageStore?.record(userId, {
        runId,
        messageId: lastAssistant?.messageId || null,
        model: runtime.client.id || 'unknown',
        usage,
      })
      this._notifyRunFinished(runId, { ok: true, ...finished })
      this.emit(userId, 'turn.finished', finished)
      await this._deliverGeneratedMedia(userId, sessionId, mediaOut, { runId })
      if (interactiveChannel && voiceText) {
        await this._deliverVoiceReply(userId, sessionId, voiceText)
      }
      return { ok: true, ...finished }
    } catch (err) {
      const appErr = err instanceof AppError
        ? err
        : controller.signal.aborted
          ? makeError(ERROR_CODES.RUN_INTERRUPTED, '回合已中断')
          : toAppError(err)
      const error = appErr.toJSON(traceId)
      const reason = controller.signal.reason?.message || ''
      const runStatus = reason === 'USER_CANCELLED'
        ? 'cancelled'
        : reason === 'TURN_TIMEOUT'
          ? 'interrupted'
          : 'failed'
      this.runStore?.finish(userId, runId, runStatus, { error })
      // write-ahead 兜底：回合中断/超时时把已经写好的回复文字落盘，不让它随失败一起蒸发
      const partialText = String(err?.partialText || '').trim()
      if (partialText && !isSilentText(partialText)) {
        this.sessions.append(userId, sessionId, {
          type: 'assistant',
          role: 'assistant',
          text: partialText,
          meta: { runId, engine: 'sdk', partial: true, interrupted: true },
        })
      }
      this.sessions.append(userId, sessionId, {
        type: 'system',
        role: 'system',
        text: `回合失败：${appErr.code} ${appErr.message}`,
        meta: { runId, error },
      })
      this.emit(userId, 'turn.failed', {
        runId,
        sessionId,
        error,
        elapsedMs: Date.now() - startedAt,
      })
      this._notifyRunFinished(runId, {
        ok: false,
        runId,
        sessionId,
        error,
        elapsedMs: Date.now() - startedAt,
      })
      return { ok: false, runId, sessionId, error }
    } finally {
      clearTimeout(turnTimer)
      this.devices?.releaseRun?.(userId, runId)
      this.activeRuns.delete(runId)
    }
  }

  async _runSdkTurn({ userId, sessionId, text, messageId, sourceDevice, channel = 'client', attachments = [] }, runtime) {
    const runRecord = this.runStore
      ? this.runStore.create(userId, {
        sessionId,
        source: channel === 'scheduler' ? 'cron' : channel === 'task' ? 'task' : 'chat',
        instruction: text,
      })
      : { runId: newId('run') }
    const runId = runRecord.runId
    const traceId = newTraceId()
    const startedAt = Date.now()
    const meta = this.sessions.get(userId, sessionId)

    const userMessage = INTERNAL_TURN_CHANNELS.has(channel)
      ? ephemeralUserMessage({ text, messageId, sourceDevice, channel, seq: meta.seq || 0 })
      : this.sessions.append(userId, sessionId, {
        type: 'user',
        role: 'user',
        text: String(text || ''),
        messageId: messageId || null,
        sourceDevice: sourceDevice || null,
        attachments: Array.isArray(attachments) ? attachments : [],
      })

    this.emit(userId, 'turn.started', { runId, traceId, sessionId, message: userMessage })

    const controller = new AbortController()
    this.activeRuns.set(runId, {
      controller,
      userId,
      sessionId,
      instruction: text,
      startedAt,
      onFinish: new Set(),
      instructionQueue: [],
    })
    const turnTimer = setTimeout(() => controller.abort(new Error('TURN_TIMEOUT')), this.config.agent.turnTimeoutMs)
    turnTimer.unref?.()

    try {
      const memoryText = this._memoryTextForTurn(userId, sessionId)
      const handoff = String(meta.handoff || '')
      const voiceReplyOn = this._voiceReplyEnabled(userId)
      const interactiveChannel = channel === 'app' || channel === 'client'
      const mediaOut = [] // 工具生成的媒体（图片/语音/视频），回合结束后作为附件消息发给用户
      const ctxInfo = this._turnContext(userId, sessionId, { isChat: interactiveChannel })
      // 动态上下文（时间/渠道/设备/主人状态/内部状态）拼在用户消息前面，system prompt 跨轮保持稳定以便缓存命中
      const turnContext = buildTurnContext({
        userId,
        channel,
        devices: this.devices.snapshot(userId),
        stateLine: ctxInfo.stateLine,
        userContextLine: ctxInfo.userContextLine,
      })
      const system = buildSystemPrompt({
        root: this.root,
        dataDir: this.dataDir,
        userId,
        memoryText,
        toolHints: this.tools.hints(userId, this.getUserRole(userId)),
        voiceReply: voiceReplyOn,
      }) + (handoff ? `\n\n## 之前对话的压缩摘要\n${handoff}` : '')

      const attachmentNotes = await this._describeAttachments(userId, attachments, text)
      const userBody = attachmentNotes ? `${text ? `${text}\n\n` : ''}${attachmentNotes}` : text
      const sdkText = `${turnContext}\n\n## 用户消息\n${userBody}`
      const result = await runSdkAgent({
        config: runtime.config,
        dataDir: this.dataDir,
        userId,
        role: this.getUserRole(userId),
        sessionId,
        runId,
        sourceDevice,
        defaultDeviceId: meta.defaultDeviceId || null,
        meta,
        text: sdkText,
        systemPrompt: system,
        contextHints: { memoryChars: memoryText.length },
        tools: this.tools,
        approvals: this.approvals,
        runStore: this.runStore,
        sessions: this.sessions,
        emit: this.emit,
        mediaOut,
        abortController: controller,
        drainInstructions: () => {
          const active = this.activeRuns.get(runId)
          if (!active?.instructionQueue.length) return []
          const items = active.instructionQueue.splice(0)
          for (const item of items) {
            this.sessions.append(userId, sessionId, {
              type: 'user',
              role: 'user',
              text: item,
              meta: { steering: true, runId },
            })
            this.emit(userId, 'run.instructed', { runId, sessionId, text: item })
          }
          return items
        },
      })

      const cleaned = this.memory.ingestTags(userId, result.text || '', { sessionId, runId })
      // 内部回合（定时任务 / 任务系统 / 设备事件）输出只有 [SILENT] 时视为静默：不写空回复、不推通知
      const silentInternalTurn = INTERNAL_TURN_CHANNELS.has(channel) && isSilentText(cleaned.text)
      const cleanedText = silentInternalTurn ? '' : cleaned.text
      const split = splitVoiceText(cleanedText, { hideVoice: voiceReplyOn })
      const voiceText = split.voiceText
      // 静默的内部回合（[SILENT]）不写空回复：空内容不进消息流（与 Jarvis 一致）
      const lastAssistant = silentInternalTurn ? null : this.sessions.append(userId, sessionId, {
        type: 'assistant',
        role: 'assistant',
        text: split.text,
        meta: { runId, usage: { ...result.usage }, engine: 'sdk' },
      })
      if (interactiveChannel && String(lastAssistant?.text || '').trim()) {
        this._judgeMoodAfterTurn({ userId, userText: text, assistantText: lastAssistant.text, runtime })
      }

      const finished = {
        runId,
        sessionId,
        message: lastAssistant,
        usage: result.usage,
        elapsedMs: Date.now() - startedAt,
        toolCalls: result.toolCalls,
      }
      if (this.contextStore && result.context) {
        const configured = configuredContextWindow(runtime.contextWindow, this.config.model?.contextWindow)
        const total = Number(result.context.totalTokens) || 0
        const maxTokens = configured || Number(result.context.maxTokens) || Number(result.context.rawMaxTokens) || DEFAULT_CONTEXT_WINDOW
        // 窗口上限被配置覆盖时（如 Jarvis 500k），空闲类分类也按新的上限重算，避免明细里还是模型默认窗口的余量
        const categories = (Array.isArray(result.context.categories) ? result.context.categories : []).map((item) => (
          item && (item.id === 'free_space' || item.kind === 'free')
            ? { ...item, tokens: Math.max(0, maxTokens - total) }
            : item
        ))
        const saved = this.contextStore.write(userId, sessionId, {
          ...result.context,
          categories,
          maxTokens,
          rawMaxTokens: maxTokens,
          percentage: total ? total / maxTokens * 100 : (Number(result.context.percentage) || 0),
        })
        if (saved) this.emit(userId, 'context.updated', { sessionId, context: saved })
        this._maybeAutoCompact(userId, sessionId, saved)
      }
      this.runStore?.finish(userId, runId, 'completed')
      this.usageStore?.record(userId, {
        runId,
        messageId: lastAssistant?.messageId || null,
        model: runtime.config.model.model || 'sdk',
        usage: result.usage,
      })
      this._notifyRunFinished(runId, { ok: true, ...finished })
      this.emit(userId, 'turn.finished', finished)
      await this._deliverGeneratedMedia(userId, sessionId, mediaOut, { runId })
      if (interactiveChannel && voiceText) {
        await this._deliverVoiceReply(userId, sessionId, voiceText)
      }
      return { ok: true, ...finished }
    } catch (err) {
      const appErr = err instanceof AppError
        ? err
        : controller.signal.aborted
          ? makeError(ERROR_CODES.RUN_INTERRUPTED, '回合已中断')
          : toAppError(err)
      const error = appErr.toJSON(traceId)
      const reason = controller.signal.reason?.message || ''
      const runStatus = reason === 'USER_CANCELLED'
        ? 'cancelled'
        : reason === 'TURN_TIMEOUT'
          ? 'interrupted'
          : 'failed'
      this.runStore?.finish(userId, runId, runStatus, { error })
      // write-ahead 兜底：回合中断/超时时把已经写好的回复文字落盘，不让它随失败一起蒸发
      const partialText = String(err?.partialText || '').trim()
      if (partialText && !isSilentText(partialText)) {
        this.sessions.append(userId, sessionId, {
          type: 'assistant',
          role: 'assistant',
          text: partialText,
          meta: { runId, engine: 'sdk', partial: true, interrupted: true },
        })
      }
      this.sessions.append(userId, sessionId, {
        type: 'system',
        role: 'system',
        text: `回合失败：${appErr.code} ${appErr.message}`,
        meta: { runId, error },
      })
      this.emit(userId, 'turn.failed', {
        runId,
        sessionId,
        error,
        elapsedMs: Date.now() - startedAt,
      })
      this._notifyRunFinished(runId, {
        ok: false,
        runId,
        sessionId,
        error,
        elapsedMs: Date.now() - startedAt,
      })
      return { ok: false, runId, sessionId, error }
    } finally {
      clearTimeout(turnTimer)
      this.devices?.releaseRun?.(userId, runId)
      this.activeRuns.delete(runId)
    }
  }
}

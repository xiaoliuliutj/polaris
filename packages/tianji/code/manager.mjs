/**
 * PC manager 的 AI 部分 + computer-use 子代理（都是 Claude Agent SDK + DeepSeek 常驻 warm 会话）
 *
 * ManagerAgent：只做判断与措辞（triage 单组/Epic、需求冲突问题），不写代码、不改文件；
 *               模型不可用时全部有确定性兜底（保证流水线仍可运行）。
 * ComputerUseAgent：电脑操作子代理，把天玑现有桌面工具（desktop.mjs）作为 in-process MCP 工具暴露。
 */
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import * as desktop from '../desktop.mjs'
import { AgentSession } from './agent-session.mjs'
import { MANAGER_SYSTEM_PROMPT, buildTriagePrompt, buildDecisionQuestionPrompt, buildComputerUseSystemPrompt, extractJson } from './prompts.mjs'

export function buildSdkEnv(modelConfig = {}) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE_CODE_')) delete env[key]
  }
  delete env.CLAUDECODE
  const key = modelConfig.apiKey
  if (key) {
    env.ANTHROPIC_API_KEY = key
    env.ANTHROPIC_AUTH_TOKEN = key
  }
  if (modelConfig.baseUrl) env.ANTHROPIC_BASE_URL = modelConfig.baseUrl
  if (modelConfig.model) env.ANTHROPIC_MODEL = modelConfig.model
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1'
  return env
}

export function slugifyTopic(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'general'
}

/** 通用常驻文本会话（streaming-input 保活 + 串行 + 超时） */
class WarmSession {
  constructor({ config, systemPrompt, mcpServers = {}, tools = [], allowedTools, maxTurns = 1, idleMs = 1800000, log = console }) {
    this.config = config
    this.systemPrompt = systemPrompt
    this.mcpServers = mcpServers
    this.tools = tools
    this.allowedTools = allowedTools
    this.maxTurns = maxTurns
    this.idleMs = idleMs
    this.log = log
    this.session = null
    this.queue = Promise.resolve()
    this.lastError = null
    this.calls = 0
  }

  _ensure() {
    if (this.session && !this.session.disposed && !this.session.dead) return this.session
    const stateDir = this.config?.stateDir || process.cwd()
    const sdkOptions = {
      cwd: stateDir,
      model: this.config?.model?.model || undefined,
      permissionMode: 'default',
      systemPrompt: { type: 'custom', prompt: this.systemPrompt, snapshot: false },
      tools: this.tools,
      ...(this.allowedTools ? { allowedTools: this.allowedTools } : {}),
      mcpServers: this.mcpServers,
      includePartialMessages: false,
      settingSources: [],
      maxTurns: this.maxTurns,
      env: buildSdkEnv(this.config?.model || {}),
    }
    this.session = new AgentSession({ sdkOptions, idleMs: this.idleMs, onDispose: () => { this.session = null } })
    return this.session
  }

  _askNow(prompt, { timeoutMs = 120000 } = {}) {
    return new Promise((resolve, reject) => {
      let text = ''
      let settled = false
      const controller = new AbortController()
      const timer = setTimeout(() => {
        try { controller.abort(new Error('timeout')) } catch {}
        if (!settled) { settled = true; reject(new Error(`WarmSession 超时（${timeoutMs}ms）`)) }
      }, timeoutMs)
      timer.unref?.()
      const run = async () => {
        try {
          const session = this._ensure()
          for await (const msg of session.runTurn(prompt, { abortController: controller })) {
            if (msg.type === 'assistant') {
              for (const block of msg.message?.content || []) {
                if (block.type === 'text' && block.text) text = block.text
              }
            } else if (msg.type === 'result') {
              if (msg.result) text = msg.result
              if (msg.is_error) throw new Error(String(msg.result || msg.subtype || 'Agent SDK 执行失败'))
            }
          }
          if (settled) return
          settled = true
          clearTimeout(timer)
          this.calls += 1
          this.lastError = null
          resolve(String(text || '').trim())
        } catch (err) {
          if (settled) return
          settled = true
          clearTimeout(timer)
          this.lastError = String(err?.message || err)
          try { this.session?.dispose?.('error') } catch {}
          this.session = null
          reject(err)
        }
      }
      run()
    })
  }

  ask(prompt, opts = {}) {
    const next = this.queue.catch(() => {}).then(() => this._askNow(prompt, opts))
    this.queue = next.catch(() => {})
    return next
  }

  dispose() {
    try { this.session?.dispose?.('dispose') } catch {}
    this.session = null
  }

  get busy() { return !!this.session?.busy }

  get status() {
    if (this.busy) return 'busy'
    if (this.lastError) return 'error'
    return 'idle'
  }
}

export class ManagerAgent {
  constructor({ config, log = console }) {
    this.config = config
    this.log = log
    this.agent = new WarmSession({
      config,
      systemPrompt: MANAGER_SYSTEM_PROMPT,
      tools: [],
      mcpServers: {},
      maxTurns: 1,
      idleMs: Number(config?.manager?.idleMs) || 1800000,
      log,
    })
  }

  get status() {
    if (!this.config?.model?.apiKey) return 'unconfigured'
    return this.agent.status
  }

  async _askJson(prompt, { timeoutMs = 60000 } = {}) {
    const text = await this.agent.ask(prompt, { timeoutMs })
    return extractJson(text)
  }

  /** 判定单组 or Epic；模型不可用时用确定性兜底 */
  async triage({ requirement, context = '', agents = [] }) {
    const text = String(requirement || '')
    let fallback = null
    const lower = text.toLowerCase()
    const matched = agents.find((a) => {
      const names = [a.agentId, a.topic, ...(Array.isArray(a.modules) ? a.modules : [])].filter(Boolean)
      return names.some((n) => lower.includes(String(n).toLowerCase().replace(/^packages\//, '')))
    })
    fallback = { scope: 'single', agentId: matched?.agentId || '', newTopic: matched ? '' : 'general', reason: 'fallback 关键词匹配' }
    if (!this.config?.model?.apiKey) return fallback
    try {
      const obj = await this._askJson(buildTriagePrompt({ requirement: text, context, agents }), { timeoutMs: 60000 })
      if (obj && (obj.scope === 'epic' || obj.scope === 'single')) {
        return {
          scope: obj.scope,
          agentId: obj.scope === 'single' && obj.agentId ? String(obj.agentId).trim() : '',
          newTopic: obj.scope === 'single' ? slugifyTopic(obj.newTopic || obj.agentId || 'general') : '',
          reason: String(obj.reason || '').slice(0, 400),
        }
      }
    } catch (err) {
      this.log?.warn?.('[manager] triage 模型失败，使用兜底：', err?.message || err)
    }
    return fallback
  }

  /** 需求冲突问题（给主人的措辞）；模型失败退回模板 */
  async decisionQuestion({ key, existing, proposed, taskId, agentId }) {
    const fallback = {
      question: `参数 ${key} 已定为 ${JSON.stringify(existing.value)}（来源 ${existing.source || '用户'}${existing.date ? '，' + existing.date.slice(0, 10) : ''}），但当前需求（任务 ${taskId}，功能组 ${agentId}）建议改为 ${JSON.stringify(proposed.value)}（理由：${proposed.rationale || '未说明'}）。要以哪个为准？`,
      options: [`保持 ${JSON.stringify(existing.value)}`, `改为 ${JSON.stringify(proposed.value)}`],
    }
    if (!this.config?.model?.apiKey) return fallback
    try {
      const obj = await this._askJson(buildDecisionQuestionPrompt({ key, existing, proposed, taskId, agentId }), { timeoutMs: 60000 })
      if (obj?.question) return { question: String(obj.question).slice(0, 1000), options: Array.isArray(obj.options) ? obj.options.slice(0, 6).map((x) => String(x).slice(0, 200)) : fallback.options }
    } catch {}
    return fallback
  }

  dispose() { this.agent.dispose() }
}

function desktopToolDefs() {
  const opt = (schema) => schema.optional()
  const fsExtra = (args) => {
    const out = { ...args }
    delete out.sendToUser
    return out
  }
  const withImage = (res) => {
    if (!res || typeof res !== 'object') return { content: [{ type: 'text', text: String(res) }] }
    const { imageBase64, ...meta } = res
    const content = [{ type: 'text', text: JSON.stringify(meta) }]
    if (imageBase64) content.push({ type: 'image', data: imageBase64, mimeType: res.mime || 'image/png' })
    return { content }
  }
  const jsonRes = (res) => ({ content: [{ type: 'text', text: typeof res === 'string' ? res : JSON.stringify(res ?? null) }] })
  return [
    tool('screenshot', '截取当前屏幕/区域/指定窗口的截图（返回图片）。', {
      mode: opt(z.enum(['screen', 'region', 'window'])),
      x: opt(z.number()), y: opt(z.number()), width: opt(z.number()), height: opt(z.number()),
      window: opt(z.string()), bringToFront: opt(z.boolean()),
    }, async (args) => withImage(desktop.screenshot({ ...args, sendToUser: false }))),
    tool('camera', '用摄像头拍摄一张 JPEG 照片（默认设备名：1080P USB Camera）。', {
      cameraName: opt(z.string()), fileName: opt(z.string()),
    }, async (args) => withImage(desktop.camera(args))),
    tool('mouse_control', '模拟鼠标：position/move/click/scroll/drag（物理像素坐标）。', {
      action: z.enum(['position', 'move', 'click', 'scroll', 'drag']),
      x: opt(z.number()), y: opt(z.number()), button: opt(z.enum(['left', 'right', 'middle'])),
      double: opt(z.boolean()), direction: opt(z.enum(['up', 'down'])), amount: opt(z.number()),
      toX: opt(z.number()), toY: opt(z.number()), window: opt(z.string()),
    }, async (args) => jsonRes(await desktop.mouseControl(args))),
    tool('keyboard_control', '模拟键盘：type 输入文本 / press 按键组合（如 ctrl+c、enter、alt+tab）。', {
      action: z.enum(['type', 'press']),
      text: opt(z.string()), keys: opt(z.string()), repeat: opt(z.number()), intervalMs: opt(z.number()), window: opt(z.string()),
    }, async (args) => jsonRes(await desktop.keyboardControl(args))),
    tool('input_session', '键鼠控制会话：start 进入快速模式 / stop 结束 / status 查询。', {
      action: z.enum(['start', 'stop', 'status']),
    }, async (args) => jsonRes(await desktop.inputSession(args))),
    tool('browser_control', '无头浏览器操作网页（不抢键鼠）：open/click/fill/type/press/text/html/title/url/eval/wait/shot/tabs/newtab/close。', {
      action: z.enum(['open', 'click', 'fill', 'type', 'press', 'text', 'html', 'title', 'url', 'shot', 'eval', 'wait', 'tabs', 'newtab', 'close']),
      url: opt(z.string()), selector: opt(z.string()), text: opt(z.string()), role: opt(z.string()), name: opt(z.string()),
      value: opt(z.string()), key: opt(z.string()), code: opt(z.string()), path: opt(z.string()), full: opt(z.boolean()),
      ms: opt(z.number()), timeout: opt(z.number()), delay: opt(z.number()),
    }, async (args) => withImage(await desktop.browserControl(fsExtra(args)))),
  ]
}

export const COMPUTER_USE_ALLOWED_TOOLS = [
  'mcp__desktop__screenshot',
  'mcp__desktop__mouse_control',
  'mcp__desktop__keyboard_control',
  'mcp__desktop__input_session',
  'mcp__desktop__browser_control',
]

export class ComputerUseAgent {
  constructor({ config, log = console }) {
    this.config = config
    this.log = log
    const server = createSdkMcpServer({ name: 'desktop', version: '1.0.0', instructions: 'Windows desktop tools', tools: desktopToolDefs() })
    this.agent = new WarmSession({
      config,
      systemPrompt: buildComputerUseSystemPrompt(),
      tools: [],
      allowedTools: COMPUTER_USE_ALLOWED_TOOLS,
      mcpServers: { desktop: server },
      maxTurns: Number(config?.computerUse?.maxTurns) || 30,
      idleMs: Number(config?.computerUse?.idleMs) || 1800000,
      log,
    })
  }

  get status() {
    if (!this.config?.model?.apiKey) return 'unconfigured'
    return this.agent.status
  }

  async runTask({ taskId, requirement, context = '' }) {
    const prompt = [
      `任务：${taskId}`,
      `需求：${requirement}`,
      context ? `补充上下文：${String(context).slice(0, 2000)}` : '',
      '请使用桌面工具完成上述操作；完成后按约定输出 JSON。',
    ].filter(Boolean).join('\n')
    const text = await this.agent.ask(prompt, { timeoutMs: Number(this.config?.computerUse?.timeoutMs) || 600000 })
    const json = extractJson(text)
    return { text, json }
  }

  dispose() { this.agent.dispose() }
}

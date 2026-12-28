/**
 * Claude Code SDK Agent（Polaris 版）
 *
 * 与 Jarvis 使用同一个 @anthropic-ai/claude-agent-sdk：
 *   - SDK 负责模型/tool loop/流式/会话
 *   - Polaris 通过 in-process MCP server 暴露自己的工具（memory/file/device）
 *   - canUseTool 接到 Polaris 审批
 *   - systemPrompt 每轮刷新（snapshot:false）
 *
 * 常驻会话（warm session，config.agent.warmSession.enabled=true）：
 *   - 同一（用户+sessionId）复用同一个 claude CLI 进程（streaming input 保活），避免每回合 6~8 秒冷启
 *   - 配置/系统提示/工具 schema 变化或空闲 TTL 到期时销毁重建；下次回合用 resumeSessionId 续上下文
 *   - 出问题时把 enabled 关掉即可回到每回合 query() 的旧路径
 *
 * 返回：{ text, usage, sessionId, toolCalls, sawDelta }
 */
import crypto from 'node:crypto'
import { query, createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { resolveModelKey } from '../../packages/shared/config.mjs'
import { ERROR_CODES, makeError, toAppError } from '../../packages/shared/errors.mjs'
import { newId } from '../../packages/shared/ids.mjs'
import { estimateContextUsage } from './context-store.mjs'
import { AgentSession } from './agent-session.mjs'

const DEFAULT_SERVER = 'polaris'
const warmSessions = new Map() // key `${userId}:${sessionId}` -> { fp, state, session }

function hashText(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex')
}

export function killAllWarmSessions(reason = 'shutdown') {
  const entries = [...warmSessions.values()]
  warmSessions.clear()
  for (const e of entries) {
    try { e.session.dispose(reason) } catch {}
  }
}

export async function disposeAllWarmSessions(reason = 'shutdown') {
  const entries = [...warmSessions.values()]
  warmSessions.clear()
  await Promise.all(entries.map((e) => e.session.disposeAsync(reason).catch(() => {})))
}

function safeText(value, max = 6000) {
  let text
  try { text = typeof value === 'string' ? value : JSON.stringify(value) } catch { text = String(value) }
  return text.length > max ? text.slice(0, max) + `\n…[已截断，共 ${text.length} 字]` : text
}

function zodFor(prop = {}) {
  let schema
  if (prop.type === 'string') schema = z.string()
  else if (prop.type === 'number') schema = z.number()
  else if (prop.type === 'boolean') schema = z.boolean()
  else if (prop.type === 'array') schema = z.array(z.any())
  else if (prop.type === 'object') schema = z.object({}).passthrough()
  else schema = z.any()
  if (prop.description) schema = schema.describe(String(prop.description))
  return schema.optional()
}

function zodShape(inputSchema = {}) {
  const shape = {}
  for (const [key, prop] of Object.entries(inputSchema.properties || {})) {
    shape[key] = zodFor(prop)
  }
  return shape
}

function buildSdkEnv(config) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE_CODE_')) delete env[key]
  }
  delete env.CLAUDECODE
  const key = resolveModelKey(config)
  if (!key) {
    throw makeError(ERROR_CODES.MODEL_PROVIDER_ERROR, '未配置模型 API Key（model.apiKeyEnv 指向的环境变量为空）')
  }
  env.ANTHROPIC_API_KEY = key
  env.ANTHROPIC_AUTH_TOKEN = key
  if (config.model.baseUrl) env.ANTHROPIC_BASE_URL = config.model.baseUrl
  if (config.model.model) env.ANTHROPIC_MODEL = config.model.model
  // 禁用 SDK 的后台任务：命令超时后直接结束并返回错误，不再「转后台但不杀进程」。
  // 否则长时间轮询类命令会留下僵尸后台任务，SDK 单回合等不到 result，整个回合被吊死（2026-12-28 实际事故）。
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1'
  return env
}

function stripToolName(name) {
  const prefix = `mcp__${DEFAULT_SERVER}__`
  return name.startsWith(prefix) ? name.slice(prefix.length) : name
}

/**
 * 构造一份“执行期状态 + 工具 runtime”。state 会在常驻会话跨回合复用时被更新当前回合的可变字段。
 * 工具 handler 与 canUseTool 都通过 state 读取当前回合的 userId/sessionId/runId/emit 等。
 */
function buildRuntime({ config, state }) {
  const { tools, sessions, runStore, approvals, emit } = state
  const schemas = (typeof tools.schemas === 'function' ? tools.schemas({ userId: state.userId, role: state.role }) : []) || []
  state.schemas = schemas
  const toolNameMap = new Map(
    schemas.map((schema) => [String(schema.name).replace(/[^A-Za-z0-9_]/g, '_'), schema.name])
  )
  const mcpTools = schemas.map((schema) => tool(
    schema.name,
    schema.description || schema.name,
    zodShape(schema.inputSchema),
    async (args) => {
      const callId = newId('call')
      state.toolCalls = (state.toolCalls || 0) + 1
      const runId = state.runId
      const sessionId = state.sessionId
      const userId = state.userId
      const toolCtx = { userId, role: state.role, sessionId, runId, sourceDevice: state.sourceDevice, defaultDeviceId: state.defaultDeviceId, messageId: state.messageId, media: state.media }
      emit(userId, 'tool.call', { runId, sessionId, callId, name: schema.name, args: args || {} })
      const step = runStore?.addStep(userId, runId, { type: 'tool', name: schema.name, status: 'running' })
      try {
        const result = await tools.execute(schema.name, args || {}, toolCtx)
        const content = safeText(result.data)
        sessions?.append?.(userId, sessionId, {
          type: 'tool',
          role: 'tool',
          text: content,
          toolCallId: callId,
          toolName: schema.name,
          meta: { runId, engine: 'sdk' },
        })
        runStore?.finishStep(userId, runId, step?.stepId, { status: 'ok', resultSummary: content.slice(0, 1000) })
        emit(userId, 'tool.result', {
          runId,
          sessionId,
          callId,
          name: schema.name,
          ok: true,
          summary: content.slice(0, 500),
        })
        return { content: [{ type: 'text', text: content }] }
      } catch (err) {
        const appErr = toAppError(err)
        const content = `${appErr.code}: ${appErr.message}`
        sessions?.append?.(userId, sessionId, {
          type: 'tool',
          role: 'tool',
          text: content,
          toolCallId: callId,
          toolName: schema.name,
          meta: { runId, engine: 'sdk', error: appErr.toJSON() },
        })
        runStore?.finishStep(userId, runId, step?.stepId, { status: 'failed', resultSummary: content })
        emit(userId, 'tool.result', {
          runId,
          sessionId,
          callId,
          name: schema.name,
          ok: false,
          error: appErr.toJSON(),
        })
        return { content: [{ type: 'text', text: `${appErr.code}: ${appErr.message}` }], isError: true }
      }
    }
  ))

  const mcpServer = createSdkMcpServer({
    name: DEFAULT_SERVER,
    version: '1.0.0',
    instructions: 'Polaris tools: memory, files, and device capabilities. Prefer device tools for file/command work.',
    tools: mcpTools,
  })

  const approvalTools = new Set(config.agent.requireApprovalTools || [])
  const canUseTool = async (toolName, input, options) => {
    const rawName = stripToolName(toolName)
    const name = toolNameMap.get(rawName) || rawName
    const userId = state.userId
    const runId = state.runId
    const sessionId = state.sessionId
    const needsApproval = approvalTools.has(name) || tools.requiresApproval?.(name)
    // 同一用户对同一工具审批同意过一次后免审批
    if (!needsApproval || !approvals || approvals.isToolApproved?.(userId, name)) {
      return { behavior: 'allow', updatedInput: input }
    }
    const { approval, wait } = approvals.create({ userId, runId, tool: name, args: input })
    emit(userId, 'approval.request', { runId, sessionId, approval })
    const decision = await wait
    if (decision.approved) return { behavior: 'allow', updatedInput: input }
    emit(userId, 'tool.result', {
      runId,
      sessionId,
      callId: options?.toolUseID || null,
      name,
      ok: false,
      error: { code: ERROR_CODES.TOOL_DENIED, message: `审批未通过：${decision.reason}` },
    })
    return { behavior: 'deny', message: `审批未通过：${decision.reason}` }
  }

  return { schemas, toolNameMap, mcpServer, canUseTool }
}

export async function runSdkAgent({
  config,
  dataDir,
  userId,
  role = 'user',
  sessionId,
  runId,
  sourceDevice,
  defaultDeviceId,
  meta,
  text,
  systemPrompt,
  tools,
  approvals,
  runStore,
  sessions,
  emit,
  mediaOut = null,
  abortController,
  drainInstructions,
  contextHints = {},
}) {
  if (config.model.provider !== 'anthropic') {
    throw makeError(
      ERROR_CODES.MODEL_PROVIDER_ERROR,
      'Claude Code SDK 需要 Anthropic 兼容模型（model.provider=anthropic）。OpenAI 兼容请切回 agent.engine=custom。'
    )
  }

  let toolCalls = 0
  let usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  let activeSessionId = meta?.agentSessionId || null
  // 兼容旧数据：agent_* 是 Polaris 自己生成的占位 ID，不是 Claude Code session
  if (String(activeSessionId || '').startsWith('agent_')) activeSessionId = null
  let fullText = ''
  let sawDelta = false
  // 已从流式/助手消息收到的文字（write-ahead 兜底：回合被中断/超时时随错误带回，由上层落盘，避免已写好的回复凭空蒸发）
  let partialText = ''
  let latestContext = null

  const baseState = {
    userId, role, sessionId, runId, sourceDevice, defaultDeviceId, messageId: null, media: mediaOut,
    tools, sessions, runStore, approvals, emit, config, toolCalls: 0,
  }
  const baseRuntime = buildRuntime({ config, state: baseState })
  let state = baseState
  let runtime = baseRuntime
  let warmSession = null

  const warmEnabled = config.agent?.warmSession?.enabled === true
  if (warmEnabled) {
    const key = `${userId}:${sessionId}`
    const fp = hashText(JSON.stringify({
      cwd: dataDir,
      model: config.model.model || '',
      baseUrl: config.model.baseUrl || '',
      systemPrompt: systemPrompt || '',
      schemas: baseRuntime.schemas,
      maxToolCalls: config.agent.maxToolCalls || 0,
    }))
    const existing = warmSessions.get(key)
    const resumeId = activeSessionId || null
    const canReuse = !!(
      existing
      && !existing.session.disposed
      && !existing.session.busy
      && existing.fp === fp
      && resumeId
      && existing.session.activeSessionId === resumeId
    )
    if (canReuse) {
      Object.assign(existing.state, {
        userId, role, sessionId, runId, sourceDevice, defaultDeviceId, media: mediaOut, messageId: null,
        tools, sessions, runStore, approvals, emit, config, toolCalls: 0, schemas: existing.state.schemas,
      })
      state = existing.state
      runtime = null // 复用已有会话的 MCP/canUseTool（绑定在 existing.state 上）
      warmSession = existing.session
    } else if (existing && existing.session.busy) {
      // 同一会话已有进行中的常驻回合：本次退回一次性 query()，不动常驻会话
      warmSession = null
    } else {
      if (existing) {
        warmSessions.delete(key)
        try { await existing.session.disposeAsync('config-changed') } catch {}
      }
      const sdkOptions = {
        cwd: dataDir,
        model: config.model.model,
        permissionMode: 'default',
        systemPrompt: { type: 'custom', prompt: systemPrompt, snapshot: false },
        mcpServers: { [DEFAULT_SERVER]: baseRuntime.mcpServer },
        canUseTool: baseRuntime.canUseTool,
        includePartialMessages: true,
        // 空数组会屏蔽 ~/.claude/skills 的自定义 skill 发现；只读 user 级设置（无 settings.json 时无副作用）
        settingSources: ['user'],
        skills: 'all',
        tools: { type: 'preset', preset: 'claude_code' },
        env: buildSdkEnv(config),
      }
      const entry = { fp, state: baseState, session: null }
      entry.session = new AgentSession({
        sdkOptions,
        resumeSessionId: resumeId,
        idleMs: Number(config.agent?.warmSession?.idleMs) > 0 ? Number(config.agent.warmSession.idleMs) : 300000,
        onDispose: () => { if (warmSessions.get(key) === entry) warmSessions.delete(key) },
      })
      warmSessions.set(key, entry)
      warmSession = entry.session
    }
  }

  async function runOnce(prompt) {
    let collected = ''
    let runSawDelta = false
    let lastResult = null
    let runUsage = null
    // 单次 API 调用的 usage（最后一条 assistant 消息）—— 当前上下文占用要用它；
    // result.usage 是整轮所有 API 调用的累计值（工具循环十几步会累到几百万），不能拿来算上下文。
    let lastCallUsage = null
    let iterable
    let contextSource = null
    if (warmSession) {
      iterable = warmSession.runTurn(prompt, { abortController })
      contextSource = warmSession
    } else {
      const q = query({
        prompt,
        options: {
          cwd: dataDir,
          model: config.model.model,
          permissionMode: 'default',
          systemPrompt: { type: 'custom', prompt: systemPrompt, snapshot: false },
          mcpServers: { [DEFAULT_SERVER]: baseRuntime.mcpServer },
          canUseTool: baseRuntime.canUseTool,
          includePartialMessages: true,
          // 空数组会屏蔽 ~/.claude/skills 的自定义 skill 发现；只读 user 级设置（无 settings.json 时无副作用）
          settingSources: ['user'],
          // 启用发现到的全部自定义 skill（~/.claude/skills 与项目 .claude/skills）+ 内置 skill
          skills: 'all',
          // 放开 Claude Code 内置工具（Bash / Read / Write / Edit / WebSearch / WebFetch 等）：
          // 单用户先用着，能力与 Jarvis 时代一致；多人隔离方案以后再收紧
          tools: { type: 'preset', preset: 'claude_code' },
          maxTurns: Math.max(1, Math.min(Number(config.agent.maxToolCalls) || 100, 100)),
          ...(activeSessionId ? { resume: activeSessionId } : {}),
          abortController,
          env: buildSdkEnv(config),
          ...(approvals?.create ? {} : {}),
        },
      })
      // query() 需要把 state 绑定到本次 runtime 的绑定：baseState 已被 baseRuntime 使用；non-warm 下 state 就是 baseState
      iterable = q
      contextSource = q
    }

    for await (const msg of iterable) {
      if (msg.type === 'system' && msg.subtype === 'init' && msg.session_id) {
        activeSessionId = msg.session_id
        sessions?.setAgentSessionId?.(userId, sessionId, activeSessionId)
        continue
      }

      if (msg.type === 'stream_event') {
        const event = msg.event
        if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) {
          runSawDelta = true
          sawDelta = true
          collected += event.delta.text
          partialText = collected
          emit(userId, 'text.delta', { runId, sessionId, text: event.delta.text })
        }
        continue
      }

      if (msg.type === 'assistant') {
        const u = msg.message?.usage
        if (u) {
          runUsage = {
            input: Number(u.input_tokens) || 0,
            output: Number(u.output_tokens) || 0,
            cacheRead: Number(u.cache_read_input_tokens) || 0,
            cacheWrite: Number(u.cache_creation_input_tokens) || 0,
          }
          lastCallUsage = { ...runUsage }
        }
        // 没有流式事件时，用完整 assistant 消息兜底
        if (!runSawDelta) {
          for (const block of (msg.message?.content || [])) {
            if (block.type === 'text' && block.text) {
              collected += block.text
              partialText = collected
              for (let i = 0; i < block.text.length; i += 120) {
                emit(userId, 'text.delta', { runId, sessionId, text: block.text.slice(i, i + 120) })
              }
            }
          }
        }
        continue
      }

      if (msg.type === 'result') {
        lastResult = msg
        if (msg.usage) {
          runUsage = {
            input: Number(msg.usage.input_tokens) || 0,
            output: Number(msg.usage.output_tokens) || 0,
            cacheRead: Number(msg.usage.cache_read_input_tokens) || 0,
            cacheWrite: Number(msg.usage.cache_creation_input_tokens) || 0,
          }
        }
      }
    }

    if (!lastResult) {
      throw makeError(ERROR_CODES.RUN_INTERRUPTED, 'Agent SDK 未返回结果')
    }
    if (lastResult.is_error) {
      throw makeError(ERROR_CODES.MODEL_PROVIDER_ERROR, String(lastResult.result || lastResult.subtype || 'Agent SDK 执行失败'))
    }

    // 上下文明细：SDK 的 getContextUsage 优先；拿不到时按「最后一次 API 调用」的 usage 估算。
    // 不能用 result.usage：它是整轮（含所有工具循环步骤）的累计用量，会算出 >100% 的假占用。
    let runContext = null
    try {
      if (typeof contextSource?.getContextUsage === 'function') {
        runContext = await contextSource.getContextUsage({ detail: 'summary' })
      }
    } catch (err) {
      console.warn('[sdk] getContextUsage 失败，回退估算：', err?.message || err)
    }
    const hasUsed = !!(runContext?.categories || []).some((c) => c && c.kind !== 'free' && c.kind !== 'deferred' && Number(c.tokens) > 0)
    if ((!runContext || !hasUsed) && lastCallUsage) {
      const contextTokens = (Number(lastCallUsage.input) || 0)
        + (Number(lastCallUsage.cacheRead) || 0)
        + (Number(lastCallUsage.cacheWrite) || 0)
        + (Number(lastCallUsage.output) || 0)
      const modelWindow = Math.max(0, ...Object.values(lastResult.modelUsage || {}).map((item) => Number(item?.contextWindow) || 0))
      const estimate = estimateContextUsage({
        totalTokens: contextTokens,
        systemChars: String(systemPrompt || '').length,
        memoryChars: Number(contextHints.memoryChars) || 0,
        toolChars: JSON.stringify(baseRuntime.schemas || []).length,
        maxTokens: modelWindow || undefined,
      })
      runContext = { ...estimate, estimated: true }
    }

    const finalText = String(lastResult.result || collected || '')
    if (finalText) fullText += (fullText ? '\n' : '') + finalText
    if (runUsage) {
      usage.input += runUsage.input
      usage.output += runUsage.output
      usage.cacheRead += runUsage.cacheRead
      usage.cacheWrite += runUsage.cacheWrite
    }
    if (runContext) latestContext = runContext
    return { text: finalText, sawDelta: runSawDelta }
  }

  let prompt = String(text || '')
  while (true) {
    try {
      await runOnce(prompt)
    } catch (err) {
      // 回合被中断/超时/异常时把已经写好的部分文字带回去，上层可落盘，不让回复陪葬
      if (partialText && err && typeof err === 'object' && !err.partialText) {
        try { err.partialText = partialText } catch {}
      }
      throw err
    }
    const next = drainInstructions?.() || []
    if (!next.length) break
    prompt = next.join('\n')
  }

  toolCalls = Number(state.toolCalls) || 0
  return {
    text: fullText,
    usage,
    sessionId: activeSessionId,
    toolCalls,
    sawDelta,
    context: latestContext,
  }
}

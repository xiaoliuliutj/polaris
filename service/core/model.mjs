/**
 * 模型适配层
 *
 * 统一接口：complete({ system, messages, tools, signal }) → { text, toolCalls, usage }
 * 内部消息：
 *   { role:'user', content }
 *   { role:'assistant', content, toolCalls?: [{ id, name, args }] }
 *   { role:'tool', toolCallId, name, content }
 *
 * 首发适配：mock（离线测试）、openai（兼容 /chat/completions）、anthropic（/messages）。
 * 新增 provider 只加一个 adapter，不改 Agent 循环。
 */
import { ERROR_CODES, AppError, makeError } from '../../packages/shared/errors.mjs'
import { newId } from '../../packages/shared/ids.mjs'
import { resolveModelKey } from '../../packages/shared/config.mjs'

function joinUrl(base, suffix) {
  if (!base) return suffix
  return base.replace(/\/+$/, '') + suffix
}

// The offline mock receives the same turn envelope as real providers. Keep
// its deterministic command parser focused on the user payload after the
// explicit boundary, so dynamic environment metadata does not leak into
// generated tool arguments or smoke replies.
function mockUserText(content) {
  const text = String(content || '')
  const marker = '\n\n## 用户消息\n'
  const index = text.indexOf(marker)
  return index >= 0 ? text.slice(index + marker.length) : text
}

function timeoutSignal(parent, ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('MODEL_TIMEOUT')), ms)
  const onAbort = () => controller.abort(parent.reason || new Error('ABORTED'))
  if (parent) {
    if (parent.aborted) onAbort()
    else parent.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer)
      if (parent) parent.removeEventListener('abort', onAbort)
    },
  }
}

function mapFetchError(err) {
  if (err?.name === 'AbortError' || err?.message === 'MODEL_TIMEOUT' || err?.message === 'ABORTED') {
    return makeError(ERROR_CODES.MODEL_TIMEOUT, '模型调用超时或已取消', { retryable: true })
  }
  return makeError(ERROR_CODES.MODEL_PROVIDER_ERROR, `模型请求失败：${err.message}`, { retryable: true, cause: err })
}

function resolveCompleteMaxTokens(config, maxTokens) {
  if (maxTokens === undefined) return config.model.maxTokens
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
    throw makeError(ERROR_CODES.MODEL_PROVIDER_ERROR, 'maxTokens must be a positive integer')
  }
  return maxTokens
}

async function readJsonResponse(res) {
  const text = await res.text()
  let body = null
  try { body = text ? JSON.parse(text) : null } catch {}
  if (!res.ok) {
    const msg = body?.error?.message || body?.message || text.slice(0, 300) || `HTTP ${res.status}`
    throw makeError(ERROR_CODES.MODEL_PROVIDER_ERROR, `模型服务返回 ${res.status}：${msg}`, {
      details: { status: res.status },
      retryable: res.status === 429 || res.status >= 500,
      retryAfterMs: res.status === 429 ? 3000 : null,
    })
  }
  if (!body) throw makeError(ERROR_CODES.MODEL_PROVIDER_ERROR, '模型返回非 JSON', { retryable: true })
  return body
}

/**
 * 解析 SSE 响应流：OpenAI 兼容与 Anthropic 都是 `data: {...}` 单行 JSON（Anthropic 另有 `event: xxx`）。
 * yield { event, json }；遇到 `data: [DONE]` 结束；结束时释放 reader。
 */
async function* readSse(res) {
  const reader = res.body?.getReader()
  if (!reader) throw makeError(ERROR_CODES.MODEL_PROVIDER_ERROR, '模型响应不支持流式读取')
  const decoder = new TextDecoder()
  let buffer = ''
  let eventName = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        let line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (!line.trim()) { eventName = ''; continue }
        if (line.startsWith('event:')) { eventName = line.slice(6).trim(); continue }
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data) continue
        if (data === '[DONE]') return
        let json = null
        try { json = JSON.parse(data) } catch { continue }
        yield { event: eventName, json }
      }
    }
  } finally {
    try { await reader.cancel() } catch {}
  }
}

/** ---------------- mock ---------------- */
function createMockAdapter(config) {
  const adapter = {
    id: 'mock',
    async complete({ messages }) {
      const lastUserIndex = messages.map((m) => m.role).lastIndexOf('user')
      const lastUser = lastUserIndex >= 0 ? messages[lastUserIndex] : null
      // 只看本轮（最后一条用户消息之后）有没有工具结果；历史里旧回合的工具结果不影响本轮
      const hasToolResult = lastUserIndex >= 0 && messages.slice(lastUserIndex + 1).some((m) => m.role === 'tool')
      const text = mockUserText(lastUser?.content)
      if (!hasToolResult && text.includes('[slow]')) {
        await new Promise((resolve) => setTimeout(resolve, 2000))
      }
      if (!hasToolResult && /\[tool:([a-z0-9._-]+)\]/i.test(text)) {
        const name = text.match(/\[tool:([a-z0-9._-]+)\]/i)[1]
        const value = text.replace(/\[tool:[^\]]+\]/gi, '').trim()
        const args = name === 'sys.info'
          ? {}
          : name === 'memory.add'
            ? { type: 'fact', content: value }
            : name === 'file.write'
              ? { name: 'note.md', content: value }
              : name === 'exec.run'
                ? { cmd: value }
                : name === 'image.generate' || name === 'video.generate'
                  ? { prompt: value }
                  : { text: value }
        return {
          text: '',
          toolCalls: [{ id: newId('call'), name, args }],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }
      }
      if (hasToolResult) {
        const lastTool = [...messages].reverse().find((m) => m.role === 'tool')
        return {
          text: `工具结果：${String(lastTool?.content || '').slice(0, 2000)}`,
          toolCalls: [],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }
      }
      return {
        text: `（mock 模型）收到：${text || '（空消息）'}\n\n当前配置的模型是 mock；配置真实 provider 后即可正常对话。`,
        toolCalls: [],
        usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 },
      }
    },
    // 真流式：把整段回复切成小块逐段回调（冒烟 / 离线验证 text.delta 用）
    async stream({ system, messages, tools, signal, onDelta }) {
      const result = await adapter.complete({ system, messages, tools, signal })
      if (result.text && onDelta) {
        const size = 24
        for (let i = 0; i < result.text.length; i += size) {
          onDelta(result.text.slice(i, i + size))
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
      }
      return result
    },
  }
  return adapter
}

/** ---------------- OpenAI 兼容 ---------------- */
function toOpenAiMessages(system, messages) {
  const out = []
  if (system) out.push({ role: 'system', content: system })
  for (const m of messages) {
    if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.toolCallId, content: String(m.content ?? '') })
      continue
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      out.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((t) => ({
          id: t.id,
          type: 'function',
          function: { name: t.name, arguments: JSON.stringify(t.args || {}) },
        })),
      })
      continue
    }
    out.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content ?? '') })
  }
  return out
}

function createOpenAiAdapter(config) {
  const apiKey = resolveModelKey(config) || ''
  return {
    id: 'openai',
    async complete({ system, messages, tools, signal, maxTokens }) {
      const t = timeoutSignal(signal, config.model.timeoutMs)
      try {
        const res = await fetch(joinUrl(config.model.baseUrl, '/chat/completions'), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: config.model.model,
            messages: toOpenAiMessages(system, messages),
            tools: (tools || []).map((tool) => ({
              type: 'function',
              function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
            })),
            temperature: config.model.temperature,
            max_tokens: maxTokens,
          }),
          signal: t.signal,
        })
        const body = await readJsonResponse(res)
        const msg = body.choices?.[0]?.message || {}
        const toolCalls = (msg.tool_calls || []).map((c) => {
          let args = {}
          try { args = JSON.parse(c.function?.arguments || '{}') } catch {}
          return { id: c.id, name: c.function?.name, args }
        }).filter((c) => c.name)
        return {
          text: msg.content || '',
          toolCalls,
          usage: {
            input: body.usage?.prompt_tokens || 0,
            output: body.usage?.completion_tokens || 0,
            cacheRead: body.usage?.prompt_tokens_details?.cached_tokens || 0,
            cacheWrite: 0,
          },
          raw: body,
        }
      } catch (err) {
        throw err instanceof AppError ? err : mapFetchError(err)
      } finally {
        t.cleanup()
      }
    },
    // 真流式（SSE）：delta.content 逐块回调 onDelta；delta.tool_calls 按 index 累积 name/arguments
    async stream({ system, messages, tools, signal, onDelta }) {
      const t = timeoutSignal(signal, config.model.timeoutMs)
      try {
        const res = await fetch(joinUrl(config.model.baseUrl, '/chat/completions'), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: config.model.model,
            messages: toOpenAiMessages(system, messages),
            tools: (tools || []).map((tool) => ({
              type: 'function',
              function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
            })),
            temperature: config.model.temperature,
            max_tokens: config.model.maxTokens,
            stream: true,
            stream_options: { include_usage: true },
          }),
          signal: t.signal,
        })
        if (!res.ok) await readJsonResponse(res)
        let text = ''
        const toolCalls = new Map() // index -> { id, name, argsText }
        let usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        for await (const ev of readSse(res)) {
          const body = ev.json
          if (body?.usage) {
            usage = {
              input: body.usage.prompt_tokens || usage.input || 0,
              output: body.usage.completion_tokens || usage.output || 0,
              cacheRead: body.usage.prompt_tokens_details?.cached_tokens || 0,
              cacheWrite: 0,
            }
          }
          const delta = body?.choices?.[0]?.delta || {}
          if (delta.content) {
            text += delta.content
            onDelta?.(delta.content)
          }
          for (const tc of delta.tool_calls || []) {
            const idx = tc.index ?? 0
            const cur = toolCalls.get(idx) || { id: '', name: '', argsText: '' }
            if (tc.id) cur.id = tc.id
            if (tc.function?.name) cur.name += tc.function.name
            if (tc.function?.arguments) cur.argsText += tc.function.arguments
            toolCalls.set(idx, cur)
          }
        }
        const calls = [...toolCalls.values()].map((c) => {
          let args = {}
          try { args = JSON.parse(c.argsText || '{}') } catch {}
          return { id: c.id || newId('call'), name: c.name, args }
        }).filter((c) => c.name)
        return { text, toolCalls: calls, usage }
      } catch (err) {
        throw err instanceof AppError ? err : mapFetchError(err)
      } finally {
        t.cleanup()
      }
    },
  }
}

/** ---------------- Anthropic ---------------- */
function toAnthropicMessages(messages) {
  const out = []
  for (const m of messages) {
    if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: String(m.content ?? '') }
      const last = out[out.length - 1]
      if (last?.role === 'user' && Array.isArray(last.content) && last.content.every((b) => b.type === 'tool_result')) {
        last.content.push(block)
      } else {
        out.push({ role: 'user', content: [block] })
      }
      continue
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const content = []
      if (m.content) content.push({ type: 'text', text: m.content })
      for (const t of m.toolCalls) content.push({ type: 'tool_use', id: t.id, name: t.name, input: t.args || {} })
      out.push({ role: 'assistant', content })
      continue
    }
    out.push({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: [{ type: 'text', text: String(m.content ?? '') }],
    })
  }
  return out
}

function createAnthropicAdapter(config) {
  const apiKey = resolveModelKey(config) || ''
  return {
    id: 'anthropic',
    async complete({ system, messages, tools, signal, maxTokens }) {
      const t = timeoutSignal(signal, config.model.timeoutMs)
      try {
        const res = await fetch(joinUrl(config.model.baseUrl, '/messages'), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'anthropic-version': '2023-06-01',
            ...(apiKey ? { 'x-api-key': apiKey } : {}),
          },
          body: JSON.stringify({
            model: config.model.model,
            system,
            messages: toAnthropicMessages(messages),
            tools: (tools || []).map((tool) => ({
              name: tool.name,
              description: tool.description,
              input_schema: tool.inputSchema,
            })),
            max_tokens: maxTokens,
            temperature: config.model.temperature,
          }),
          signal: t.signal,
        })
        const body = await readJsonResponse(res)
        const text = (body.content || [])
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('')
        const toolCalls = (body.content || [])
          .filter((b) => b.type === 'tool_use')
          .map((b) => ({ id: b.id, name: b.name, args: b.input || {} }))
        return {
          text,
          toolCalls,
          usage: {
            input: body.usage?.input_tokens || 0,
            output: body.usage?.output_tokens || 0,
            cacheRead: body.usage?.cache_read_input_tokens || 0,
            cacheWrite: body.usage?.cache_creation_input_tokens || 0,
          },
          raw: body,
        }
      } catch (err) {
        throw err instanceof AppError ? err : mapFetchError(err)
      } finally {
        t.cleanup()
      }
    },
    // 真流式（SSE）：content_block_delta 的 text_delta 逐块回调；input_json_delta 拼 tool_use 参数
    async stream({ system, messages, tools, signal, onDelta }) {
      const t = timeoutSignal(signal, config.model.timeoutMs)
      try {
        const res = await fetch(joinUrl(config.model.baseUrl, '/messages'), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'anthropic-version': '2023-06-01',
            ...(apiKey ? { 'x-api-key': apiKey } : {}),
          },
          body: JSON.stringify({
            model: config.model.model,
            system,
            messages: toAnthropicMessages(messages),
            tools: (tools || []).map((tool) => ({
              name: tool.name,
              description: tool.description,
              input_schema: tool.inputSchema,
            })),
            max_tokens: config.model.maxTokens,
            temperature: config.model.temperature,
            stream: true,
          }),
          signal: t.signal,
        })
        if (!res.ok) await readJsonResponse(res)
        let text = ''
        const blocks = new Map() // index -> { type, id, name, argsText }
        let usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        for await (const ev of readSse(res)) {
          const body = ev.json
          const type = body?.type || ev.event
          if (type === 'message_start') {
            const u = body?.message?.usage || {}
            usage.input = u.input_tokens || 0
            usage.cacheRead = u.cache_read_input_tokens || 0
            usage.cacheWrite = u.cache_creation_input_tokens || 0
          } else if (type === 'content_block_start') {
            const cb = body.content_block || {}
            blocks.set(body.index, { type: cb.type, id: cb.id || '', name: cb.name || '', argsText: '' })
          } else if (type === 'content_block_delta') {
            const d = body.delta || {}
            if (d.type === 'text_delta' && d.text) {
              text += d.text
              onDelta?.(d.text)
            } else if (d.type === 'input_json_delta' && d.partial_json) {
              const cur = blocks.get(body.index)
              if (cur) cur.argsText += d.partial_json
            }
          } else if (type === 'message_delta') {
            if (body.usage?.output_tokens) usage.output = body.usage.output_tokens
          }
        }
        const toolCalls = []
        for (const b of blocks.values()) {
          if (b.type !== 'tool_use') continue
          let args = {}
          try { args = JSON.parse(b.argsText || '{}') } catch {}
          toolCalls.push({ id: b.id || newId('call'), name: b.name, args })
        }
        return { text, toolCalls, usage }
      } catch (err) {
        throw err instanceof AppError ? err : mapFetchError(err)
      } finally {
        t.cleanup()
      }
    },
  }
}

const MODEL_ADAPTERS = new Map([
  ['mock', createMockAdapter],
  ['openai', createOpenAiAdapter],
  ['anthropic', createAnthropicAdapter],
])

/** 已支持的模型 provider（新增 provider 只需在 MODEL_ADAPTERS 注册 adapter） */
export function listModelProviders() {
  return [...MODEL_ADAPTERS.keys()]
}

export function createModelClient(config) {
  const provider = config.model?.provider || 'mock'
  const create = MODEL_ADAPTERS.get(provider)
  if (!create) throw makeError(ERROR_CODES.MODEL_PROVIDER_ERROR, `不支持的模型 provider：${provider}`)
  const adapter = create(config)
  const complete = adapter.complete
  return {
    ...adapter,
    async complete(options) {
      const maxTokens = resolveCompleteMaxTokens(config, options?.maxTokens)
      return complete({ ...options, maxTokens })
    },
  }
}

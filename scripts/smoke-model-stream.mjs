/**
 * 流式输出冒烟：
 *   1. model.mjs 的 SSE 解析（OpenAI 兼容 / Anthropic）+ 中断
 *   2. 端到端：custom 引擎（mock）走真流式 → WS 多条 text.delta，且记忆标签不外发
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createModelClient } from '../service/core/model.mjs'
import { AppError } from '../packages/shared/errors.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---------------- 1. SSE 解析 ---------------- */
let lastOpenAiBody = null
let lastAnthropicBody = null
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', async () => {
    const url = req.url || ''
    let parsed = {}
    try { parsed = JSON.parse(body || '{}') } catch {}
    if (url === '/v1/slow/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '半' } }] })}\n\n`)
      const timer = setTimeout(() => { try { res.end() } catch {} }, 5000)
      req.on('close', () => clearTimeout(timer))
      return
    }
    if (url === '/v1/openai/chat/completions') {
      if (!parsed.stream) {
        lastOpenAiBody = parsed
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: 'complete' } }], usage: { prompt_tokens: 1, completion_tokens: 2 } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
      send({ choices: [{ delta: { content: '你好' } }] })
      await sleep(10)
      send({ choices: [{ delta: { content: '，世界' } }] })
      await sleep(10)
      send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'memory.add', arguments: '{"type":' } }] } }] })
      send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"fact","content":"流式"}' } }] } }] })
      send({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 7 } })
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    if (url === '/v1/anthropic/messages') {
      if (!parsed.stream) {
        lastAnthropicBody = parsed
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ content: [{ type: 'text', text: 'complete' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 2 } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const ev = (name, obj) => res.write(`event: ${name}\ndata: ${JSON.stringify(obj)}\n\n`)
      ev('message_start', { type: 'message_start', message: { usage: { input_tokens: 4, output_tokens: 0 } } })
      ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你' } })
      await sleep(10)
      ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } })
      ev('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'memory.add' } })
      ev('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"type":"fact",' } })
      ev('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"content":"流式"}' } })
      ev('message_delta', { type: 'message_delta', usage: { output_tokens: 6 } })
      ev('message_stop', { type: 'message_stop' })
      res.end()
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const baseOf = (p) => `http://127.0.0.1:${port}${p}`

function modelCfg(provider, baseUrl) {
  return {
    model: { provider, baseUrl, model: 'test-model', apiKeyEnv: 'POLARIS_SMOKE_KEY', maxTokens: 100, temperature: 0, timeoutMs: 8000 },
    agent: {},
  }
}

try {
  // OpenAI 兼容流
  {
    const client = createModelClient(modelCfg('openai', baseOf('/v1/openai')))
    const deltas = []
    const res = await client.stream({
      system: 's',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      onDelta: (d) => deltas.push(d),
    })
    check('openai：多个增量 delta', deltas.length >= 2, JSON.stringify(deltas))
    check('openai：text 拼接正确', res.text === '你好，世界', res.text)
    check('openai：流式 tool_calls 拼出完整 JSON', res.toolCalls.length === 1 && res.toolCalls[0].name === 'memory.add' && res.toolCalls[0].args?.type === 'fact' && res.toolCalls[0].args?.content === '流式', JSON.stringify(res.toolCalls))
    check('openai：usage 记账', res.usage.input === 5 && res.usage.output === 7, JSON.stringify(res.usage))
    await client.complete({ system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [] })
    check('openai complete：缺省沿用配置 max_tokens', lastOpenAiBody?.max_tokens === 100, JSON.stringify(lastOpenAiBody))
    await client.complete({ system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 1000001 })
    check('openai complete：按次覆盖 max_tokens 且无额外上限', lastOpenAiBody?.max_tokens === 1000001, JSON.stringify(lastOpenAiBody))
    const invalidValues = [0, -1, 1.5, '10']
    const invalidResults = await Promise.all(invalidValues.map((maxTokens) => client.complete({ system: 's', messages: [], maxTokens }).then(() => null, (err) => err)))
    check('complete：拒绝非正整数 maxTokens', invalidResults.every((err) => !!err && /positive integer/.test(err.message)), JSON.stringify(invalidResults.map((err) => err?.message)))
  }

  // Anthropic 流
  {
    const client = createModelClient(modelCfg('anthropic', baseOf('/v1/anthropic')))
    const deltas = []
    const res = await client.stream({
      system: 's',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      onDelta: (d) => deltas.push(d),
    })
    check('anthropic：多个增量 delta', deltas.length >= 2, JSON.stringify(deltas))
    check('anthropic：text 拼接正确', res.text === '你好', res.text)
    check('anthropic：流式 tool_use 拼出参数', res.toolCalls.length === 1 && res.toolCalls[0].name === 'memory.add' && res.toolCalls[0].args?.content === '流式', JSON.stringify(res.toolCalls))
    check('anthropic：usage 记账', res.usage.input === 4 && res.usage.output === 6, JSON.stringify(res.usage))
    await client.complete({ system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [] })
    check('anthropic complete：缺省沿用配置 max_tokens', lastAnthropicBody?.max_tokens === 100, JSON.stringify(lastAnthropicBody))
    await client.complete({ system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 1000001 })
    check('anthropic complete：按次覆盖 max_tokens 且无额外上限', lastAnthropicBody?.max_tokens === 1000001, JSON.stringify(lastAnthropicBody))
  }

  // 中断
  {
    const client = createModelClient(modelCfg('openai', baseOf('/v1/slow')))
    const controller = new AbortController()
    const deltas = []
    const started = Date.now()
    let rejected = null
    const p = client.stream({
      system: 's',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      signal: controller.signal,
      onDelta: (d) => { deltas.push(d); controller.abort(new Error('STOP_TEST')) },
    }).catch((err) => { rejected = err; return null })
    await p
    check('中断：已收到首个 delta', deltas.length === 1 && deltas[0] === '半', JSON.stringify(deltas))
    check('中断：快速失败（AppError）', !!rejected && rejected instanceof AppError && Date.now() - started < 3000, String(rejected && rejected.code))
  }
} finally {
  try { server.close() } catch {}
}

/* ---------------- 2. 端到端（WS text.delta） ---------------- */
const PORT = 17889
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-stream-'))
const configFile = path.join(tmp, 'polaris.config.json')
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'polaris.config.json'), 'utf8'))
config.server.port = PORT
config.agent.engine = 'custom'
config.model.provider = 'mock'
config.model.stream = true
config.paths.dataDir = path.join(tmp, 'data')
config.paths.logsDir = path.join(tmp, 'logs')
config.paths.releasesDir = path.join(tmp, 'releases')
fs.writeFileSync(configFile, JSON.stringify(config, null, 2))

const child = spawn(process.execPath, [path.join(ROOT, 'service', 'index.mjs')], {
  cwd: ROOT,
  env: { ...process.env, POLARIS_CONFIG: configFile },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
})
let logs = ''
child.stdout.on('data', (d) => { logs += d })
child.stderr.on('data', (d) => { logs += d })

const base = `http://127.0.0.1:${PORT}`
async function api(pathname, { method = 'GET', body, token } = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, json: await res.json().catch(() => ({})) }
}
async function waitFor(fn, ms = 15000, interval = 100) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (await fn()) return true } catch {}
    await sleep(interval)
  }
  return false
}

let ws = null
try {
  check('service 启动', await waitFor(async () => {
    try { return (await api('/health')).json.ok } catch { return false }
  }, 15000), logs.slice(-500))

  const setup = await api('/api/setup', { method: 'POST', body: { username: 'owner', password: 'test1234' } })
  const token = setup.json.data.token

  const msgs = []
  ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/client`)
  ws.addEventListener('message', (ev) => {
    try { msgs.push(JSON.parse(ev.data)) } catch {}
  })
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', reject)
  })
  ws.send(JSON.stringify({ type: 'auth', token }))
  check('WS 认证', await waitFor(() => msgs.some((m) => m.type === 'auth_ok')))

  // 第 1 轮：普通消息 → 多条 text.delta
  ws.send(JSON.stringify({ type: 'chat.send', text: '你好流式' }))
  check('第 1 轮完成', await waitFor(() => msgs.some((m) => m.type === 'turn.finished'), 15000))
  {
    const finished = msgs.find((m) => m.type === 'turn.finished')
    const runId = finished?.runId
    const deltas = msgs.filter((m) => m.type === 'text.delta' && m.runId === runId).map((m) => m.text)
    const firstDeltaIdx = msgs.findIndex((m) => m.type === 'text.delta' && m.runId === runId)
    const finishedIdx = msgs.findIndex((m) => m.type === 'turn.finished' && m.runId === runId)
    const persisted = (await api('/api/session/history?limit=20', { token })).json.data?.messages || []
    const assistant = [...persisted].reverse().find((m) => m.type === 'assistant')
    check('端到端：收到多条 text.delta（不再 120 字切块）', deltas.length >= 2, JSON.stringify(deltas))
    check('端到端：delta 拼接 == 落盘回复', deltas.join('') === String(assistant?.text || ''), JSON.stringify({ deltas: deltas.join(''), assistant: assistant?.text }))
    check('端到端：delta 早于 turn.finished', firstDeltaIdx >= 0 && firstDeltaIdx < finishedIdx)
  }

  // 第 2 轮：带记忆标签 → 标签不外发，但记忆入库
  const since = msgs.length
  ws.send(JSON.stringify({ type: 'chat.send', text: '记住这个 [MEMORY:fact:流式记忆测试] 好的' }))
  check('第 2 轮完成', await waitFor(() => msgs.slice(since).some((m) => m.type === 'turn.finished'), 15000))
  {
    const slice = msgs.slice(since)
    const finished = slice.find((m) => m.type === 'turn.finished')
    const deltas = slice.filter((m) => m.type === 'text.delta' && m.runId === finished?.runId).map((m) => m.text)
    const joined = deltas.join('')
    check('端到端：流式输出不含记忆标签', deltas.length >= 2 && !joined.includes('[MEMORY:'), JSON.stringify(deltas))
    check('端到端：标签外文本正常输出', joined.includes('（mock 模型）收到：记住这个'), joined.slice(0, 120))
    const memory = await api('/api/memory', { token })
    check('端到端：记忆标签已入库', (memory.json.data?.items || []).some((m) => String(m.content).includes('流式记忆测试')))
  }

  console.log(`\n结果：${passed} passed, ${failed} failed`)
  if (failed) {
    console.log(logs.slice(-2000))
    process.exitCode = 1
  }
} catch (err) {
  console.error('冒烟异常：', err)
  console.log(logs.slice(-3000))
  process.exitCode = 1
} finally {
  try { ws?.close() } catch {}
  child.kill('SIGTERM')
  await sleep(600)
  try { child.kill('SIGKILL') } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

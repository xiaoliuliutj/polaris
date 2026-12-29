/**
 * Jarvis App 前端（/app/）v1 接口适配冒烟：
 *   登录 → WS /ws?token= → 发消息 / assistant 事件 → sync / history
 *   → 日程 / 定时任务 → 审批 → 用量 / 价格 → 附件上传 / 媒体 → 人设 / 设置 / 工具 / 设备
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { publishAppRelease } from '../service/core/app-release.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 17891
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-appv1-'))
const configFile = path.join(tmp, 'polaris.config.json')
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'polaris.config.json'), 'utf8'))
config.server.port = PORT
config.paths.dataDir = path.join(tmp, 'data')
config.paths.logsDir = path.join(tmp, 'logs')
config.paths.releasesDir = path.join(tmp, 'releases')

// 本地假多模态服务（语音回复 / 入站图片理解 / 语音转写 / 出站图片·语音·视频生成冒烟用）
const ttsRequests = []
const mmRequests = []
const fakeWav = Buffer.from('RIFF-fake-wav-voice-reply')
const fakeGenImage = Buffer.from('fake-generated-image-png')
const fakeGenVideo = Buffer.from('fake-generated-video-mp4')
let mmBase = ''
const ttsServer = http.createServer((req, res) => {
  const url = req.url || ''
  if (req.method === 'GET' && url === '/gen.png') {
    res.writeHead(200, { 'content-type': 'image/png' })
    res.end(fakeGenImage)
    return
  }
  if (req.method === 'GET' && url === '/gen.mp4') {
    res.writeHead(200, { 'content-type': 'video/mp4' })
    res.end(fakeGenVideo)
    return
  }
  if (req.method === 'POST' && url === '/api/v1/services/aigc/video-generation/video-synthesis') {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      try { mmRequests.push({ url, body: JSON.parse(body || '{}') }) } catch {}
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ output: { task_id: 'task-app-v1' } }))
    })
    return
  }
  if (req.method === 'GET' && url === '/api/v1/tasks/task-app-v1') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ output: { task_status: 'SUCCEEDED', video_url: `${mmBase}/gen.mp4`, duration: 5 } }))
    return
  }
  if (req.method === 'POST' && (url === '/compatible-mode/v1/chat/completions'
    || url === '/api/v1/services/aigc/multimodal-generation/generation'
    || url === '/api/v1/services/audio/tts/SpeechSynthesizer')) {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let json = {}
      try { json = JSON.parse(body || '{}') } catch {}
      if (url === '/api/v1/services/audio/tts/SpeechSynthesizer') {
        ttsRequests.push({ auth: req.headers.authorization || '', body: json })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ output: { audio: { data: `data:audio/wav;base64,${fakeWav.toString('base64')}` } } }))
        return
      }
      mmRequests.push({ url, body: json })
      if (url === '/compatible-mode/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ model: json.model, choices: [{ message: { content: '这是一只柴犬，戴着红围巾' } }] }))
        return
      }
      if (json.input?.messages?.[0]?.content?.[0]?.type === 'input_audio') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ output: { text: '今天天气不错' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ output: { choices: [{ message: { content: [{ image: `${mmBase}/gen.png` }] } }] } }))
    })
    return
  }
  res.writeHead(404).end()
})
await new Promise((resolve) => ttsServer.listen(0, '127.0.0.1', resolve))
mmBase = `http://127.0.0.1:${ttsServer.address().port}`
config.speech = {
  provider: 'aliyun',
  baseUrl: mmBase,
  model: 'qwen-tts-smoke',
  voice: 'smoke-voice',
  format: 'wav',
  sampleRate: 16000,
  apiKeyEnv: 'POLARIS_SPEECH_KEY',
}
config.multimodal = {
  imageUnderstanding: { provider: 'aliyun', baseUrl: mmBase, model: 'qwen-vl-smoke', apiKeyEnv: 'POLARIS_IMAGE_UNDERSTAND_KEY' },
  speechUnderstanding: { provider: 'aliyun', baseUrl: mmBase, model: 'qwen-asr-smoke', apiKeyEnv: 'POLARIS_SPEECH_UNDERSTAND_KEY' },
  imageGeneration: { provider: 'aliyun', baseUrl: mmBase, model: 'qwen-image-smoke', apiKeyEnv: 'POLARIS_IMAGE_GEN_KEY' },
  videoGeneration: { provider: 'aliyun', baseUrl: mmBase, model: 'wan-smoke', apiKeyEnv: 'POLARIS_VIDEO_GEN_KEY', pollIntervalMs: 10 },
}
fs.writeFileSync(configFile, JSON.stringify(config, null, 2))

const child = spawn(process.execPath, [path.join(ROOT, 'service', 'index.mjs')], {
  cwd: ROOT,
  env: {
    ...process.env,
    POLARIS_CONFIG: configFile,
    POLARIS_SPEECH_KEY: 'smoke-speech-key',
    POLARIS_IMAGE_UNDERSTAND_KEY: 'smoke-mm-key',
    POLARIS_SPEECH_UNDERSTAND_KEY: 'smoke-mm-key',
    POLARIS_IMAGE_GEN_KEY: 'smoke-mm-key',
    POLARIS_VIDEO_GEN_KEY: 'smoke-mm-key',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
})
let logs = ''
child.stdout.on('data', (d) => { logs += d })
child.stderr.on('data', (d) => { logs += d })

const base = `http://127.0.0.1:${PORT}`
let passed = 0
let failed = 0

function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, ms = 15000, interval = 100) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (await fn()) return true } catch {}
    await sleep(interval)
  }
  return false
}

async function api(pathname, { method = 'GET', body, token, headers = {}, rawBody } = {}) {
  const h = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }
  let payload = rawBody
  if (body !== undefined) {
    h['content-type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload })
  const text = await res.text()
  let json = {}
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, json, text }
}

async function abortCompact(token, delayMs = 100) {
  const controller = new AbortController()
  const request = fetch(base + '/api/v1/session/compact', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: '{}',
    signal: controller.signal,
  }).catch((err) => err)
  await sleep(delayMs)
  controller.abort()
  return request
}

function connectWs(url) {
  const ws = new WebSocket(url)
  const events = []
  ws.addEventListener('message', (ev) => {
    try { events.push(JSON.parse(ev.data)) } catch {}
  })
  const closed = new Promise((resolve) => ws.addEventListener('close', (ev) => resolve(ev.code)))
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve())
    ws.addEventListener('error', () => reject(new Error('ws error')))
  })
  opened.catch(() => {})
  return { ws, events, opened, closed }
}

let conn = null
try {
  check('service 启动', await waitFor(async () => {
    try { return (await api('/health')).json.ok } catch { return false }
  }, 15000), logs.slice(-500))

  const appPage = await api('/app/')
  check('/app/ 前端可访问', appPage.status === 200 && appPage.text.includes('app.js'))

  const setup = await api('/api/setup', { method: 'POST', body: { username: 'owner', password: 'test1234' } })
  const polarisToken = setup.json.data?.token
  check('Polaris setup 建 owner', !!polarisToken)

  // ---- 登录 ----
  const badLogin = await api('/api/v1/auth/login', { method: 'POST', body: { account: 'owner', password: 'wrong' } })
  check('v1 登录：密码错误 401', badLogin.status === 401 && typeof badLogin.json.error === 'string', JSON.stringify(badLogin.json))
  const login = await api('/api/v1/auth/login', { method: 'POST', body: { account: 'owner', password: 'test1234' } })
  const token = login.json.tokenId
  check('v1 登录：返回 tokenId', login.status === 200 && typeof token === 'string' && token.length > 10, JSON.stringify(login.json))
  const unauth = await api('/api/v1/session/current')
  check('v1 未登录 401', unauth.status === 401)

  const me = await api('/api/v1/me', { token })
  check('v1 me：owner 标记', me.status === 200 && me.json.owner === true && me.json.nickname === 'owner', JSON.stringify(me.json))

  // ---- WS ----
  const badWs = connectWs(`ws://127.0.0.1:${PORT}/ws?token=not-a-token`)
  check('WS 无效 token 关闭码 4401', (await badWs.closed) === 4401)

  conn = connectWs(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(token)}&device=dev_smoke_1234`)
  await conn.opened
  check('WS 收到 hello', await waitFor(() => conn.events.some((e) => e.type === 'hello')), JSON.stringify(conn.events))
  const hello = conn.events.find((e) => e.type === 'hello')
  check('WS hello 带 clientId / owner', !!hello?.clientId && hello?.owner === true)
  conn.ws.send(JSON.stringify({ type: 'ping' }))
  check('WS ping → pong', await waitFor(() => conn.events.some((e) => e.type === 'pong')))

  const cur0 = await api('/api/v1/session/current', { token })
  check('session/current 初始形状', cur0.json.session?.sessionId === 'default' && Array.isArray(cur0.json.messages) && cur0.json.cursor === 0, JSON.stringify(cur0.json))

  // ---- 发消息 → WS 事件 ----
  const tooLong = await api('/api/v1/session/message', {
    method: 'POST', token,
    body: { text: 'x'.repeat(20001), clientMessageId: 'cm-v1-too-long' },
  })
  check('session/message 拒绝超过 20000 字符', tooLong.status === 400 && String(tooLong.json.error).includes('20000'), JSON.stringify(tooLong.json))
  const sent = await api('/api/v1/session/message', { method: 'POST', token, body: { text: 'v1 冒烟 你好', clientMessageId: 'cm-v1-1' } })
  check('session/message 接受', sent.status === 200 && sent.json.ok === true, JSON.stringify(sent.json))
  check('WS 收到 turn_status 进行中', await waitFor(() => conn.events.some((e) => e.type === 'turn_status' && ['thinking', 'writing', 'tool'].includes(e.state))))
  check('WS 收到 assistant', await waitFor(() => conn.events.some((e) => e.type === 'assistant' && String(e.text).includes('v1 冒烟 你好'))))
  check('WS 收到 turn_status done', await waitFor(() => conn.events.some((e) => e.type === 'turn_status' && e.state === 'done')))
  check('WS 收到 context 上下文明细', await waitFor(() => conn.events.some((e) => e.type === 'context' && Array.isArray(e.context?.categories) && e.context.categories.length > 0)))
  const assistantEv = conn.events.find((e) => e.type === 'assistant')
  check('assistant 事件带 id / timestamp', !!assistantEv?.id && !!assistantEv?.timestamp)

  // ---- sync / current / history ----
  const sync = await api('/api/v1/sync?after=0&limit=200', { token })
  const sMsgs = sync.json.messages || []
  const hasUser = sMsgs.some((m) => m.role === 'user' && m.text === 'v1 冒烟 你好')
  const hasBot = sMsgs.some((m) => m.role === 'bot' && String(m.text).includes('v1 冒烟 你好'))
  check('sync 返回 user + bot 消息', hasUser && hasBot, JSON.stringify(sMsgs))
  check('sync cursor 为最后 seq', sync.json.cursor > 0 && sync.json.cursor === sMsgs[sMsgs.length - 1]?.seq, JSON.stringify(sync.json.cursor))
  check('sync 不暴露 tool 消息', sMsgs.every((m) => ['user', 'bot', 'system'].includes(m.role)))
  const cur1 = await api('/api/v1/session/current', { token })
  check('session/current 与 sync 一致', (cur1.json.messages || []).length === sMsgs.length && cur1.json.cursor === sync.json.cursor)
  check('session/current 带 oldestSeq / hasMore', Number.isInteger(cur1.json.oldestSeq) && cur1.json.hasMore === false)
  const hist = await api(`/api/v1/session/history?before=${cur1.json.oldestSeq}&limit=120`, { token })
  check('session/history before=最早 seq 为空', Array.isArray(hist.json.messages) && hist.json.messages.length === 0 && hist.json.hasMore === false)

  // ---- clientMessageId 幂等 ----
  const dup = await api('/api/v1/session/message', { method: 'POST', token, body: { text: 'v1 冒烟 你好', clientMessageId: 'cm-v1-1' } })
  await sleep(300)
  const cur2 = await api('/api/v1/session/current', { token })
  check('重复 clientMessageId 不重复入会话', dup.json.ok === true && (cur2.json.messages || []).length === (cur1.json.messages || []).length, JSON.stringify({ dup: dup.json, len: cur2.json.messages?.length }))

  // ---- 打断 ----
  const int0 = await api('/api/v1/session/interrupt', { method: 'POST', token, body: {} })
  check('无进行中回合打断返回 409', int0.status === 409 && typeof int0.json.error === 'string', JSON.stringify(int0.json))
  const since = conn.events.length
  await api('/api/v1/session/message', { method: 'POST', token, body: { text: '[slow] 慢慢说', clientMessageId: 'cm-v1-slow' } })
  const thinking = await waitFor(() => conn.events.slice(since).some((e) => e.type === 'turn_status' && e.state === 'thinking'), 5000)
  const int1 = await api('/api/v1/session/interrupt', { method: 'POST', token, body: {} })
  check('进行中回合打断返回 cancelled', thinking && int1.status === 200 && int1.json.cancelled === true, JSON.stringify(int1.json))
  await waitFor(() => conn.events.slice(since).some((e) => e.type === 'turn_status' && e.state === 'done'), 8000)

  // ---- compact / read / context ----
  const ctxBefore = await api('/api/v1/context', { token })
  check('context 返回结构', ctxBefore.status === 200 && Array.isArray(ctxBefore.json.context?.categories) && ctxBefore.json.context.categories.length > 0 && ctxBefore.json.context.maxTokens > 0, JSON.stringify(ctxBefore.json))
  const ctxInCurrent = await api('/api/v1/session/current', { token })
  check('session/current 带上下文明细', Array.isArray(ctxInCurrent.json.context?.categories))
  const compact = await api('/api/v1/session/compact', { method: 'POST', token, body: {} })
  check('compact 压缩上下文', compact.status === 200 && compact.json.ok === true && compact.json.partial === false && Number(compact.json.compactedUpto) > 0, JSON.stringify(compact.json))
  const compactCurrent = await api('/api/v1/session/current', { token })
  check('compact 成功后 session/current 暴露持久化序号', Number(compactCurrent.json.session?.compactedSeq) === Number(compact.json.compactedUpto), JSON.stringify({ current: compactCurrent.json.session, compactedUpto: compact.json.compactedUpto }))
  const compactBoundarySince = conn.events.length
  const slowCompactMessage = await api('/api/v1/session/message', { method: 'POST', token, body: { text: '[slow] compact response boundary', clientMessageId: 'cm-v1-compact-boundary' } })
  check('compact 边界测试消息已接受', slowCompactMessage.status === 200 && slowCompactMessage.json.ok === true, JSON.stringify(slowCompactMessage.json))
  check('compact 边界测试回合完成', await waitFor(() => conn.events.slice(compactBoundarySince).some((e) => e.type === 'turn_status' && e.state === 'done'), 8000))
  const compactBeforeAbort = await api('/api/v1/session/current', { token })
  const abortResult = await abortCompact(token)
  const compactAfterAbort = await (async () => {
    let current = compactBeforeAbort
    await waitFor(async () => {
      current = await api('/api/v1/session/current', { token })
      return Number(current.json.session?.compactedSeq) > Number(compactBeforeAbort.json.session?.compactedSeq)
    }, 5000, 100)
    return current
  })()
  check('客户端中断后压缩仍落盘且可核对成功', (abortResult instanceof Error || abortResult?.name === 'AbortError') && Number(compactAfterAbort.json.session?.compactedSeq) > Number(compactBeforeAbort.json.session?.compactedSeq), JSON.stringify({ before: compactBeforeAbort.json.session, after: compactAfterAbort.json.session, error: abortResult.message }))
  check('压缩日志区分 HTTP 中断边界', logs.includes('request aborted') && logs.includes('layer=http_client_or_intermediary'), logs.slice(-1000))
  const ctx = await api('/api/v1/context', { token })
  check('压缩后上下文快照标 pendingCompact', ctx.json.context?.pendingCompact === true && Array.isArray(ctx.json.context?.categories), JSON.stringify(ctx.json))
  const compactAgain = await api('/api/v1/session/compact', { method: 'POST', token, body: {} })
  check('没有新消息再压缩明确报错', compactAgain.status === 400 && typeof compactAgain.json.error === 'string', JSON.stringify(compactAgain.json))
  const read = await api('/api/v1/read', { method: 'POST', token, body: {} })
  check('read ok', read.json.ok === true)

  // ---- 多会话 ----
  const sess0 = await api('/api/v1/sessions', { token })
  check('v1 会话列表初始含默认会话', sess0.json.current === 'default' && sess0.json.sessions?.some((s) => s.sessionId === 'default' && s.isCurrent === true), JSON.stringify(sess0.json))
  const sessNew = await api('/api/v1/sessions', { method: 'POST', token, body: { name: '第二会话' } })
  const newSid = sessNew.json.sessionId
  check('v1 新建会话并设为当前', sessNew.status === 200 && !!newSid && newSid !== 'default' && sessNew.json.session?.name === '第二会话', JSON.stringify(sessNew.json))
  const curNew = await api('/api/v1/session/current', { token })
  check('session/current 跟随新会话（空历史）', curNew.json.sessionId === newSid && (curNew.json.messages || []).length === 0, JSON.stringify({ sid: curNew.json.sessionId, n: curNew.json.messages?.length }))
  const sentNew = await api('/api/v1/session/message', { method: 'POST', token, body: { text: '第二会话第一句', clientMessageId: 'cm-v1-s2' } })
  const newReplied = await waitFor(async () => {
    const r = await api('/api/v1/session/current', { token })
    return (r.json.messages || []).some((m) => m.role === 'bot' && String(m.text).includes('第二会话第一句'))
  }, 15000)
  check('新会话消息只进新会话', sentNew.json.ok === true && newReplied)
  const sessList = await api('/api/v1/sessions', { token })
  check('会话列表含两个会话且当前为新会话', sessList.json.sessions?.length === 2 && sessList.json.sessions.find((s) => s.sessionId === newSid)?.isCurrent === true && sessList.json.sessions.find((s) => s.sessionId === 'default')?.isCurrent === false && sessList.json.sessions.find((s) => s.sessionId === newSid)?.preview?.includes('第二会话'), JSON.stringify(sessList.json))
  const switched = await api('/api/v1/sessions/default/switch', { method: 'POST', token, body: {} })
  check('v1 切回默认会话', switched.status === 200 && switched.json.sessionId === 'default', JSON.stringify(switched.json))
  const curDefault = await api('/api/v1/session/current', { token })
  check('切回默认会话历史保留', curDefault.json.sessionId === 'default' && (curDefault.json.messages || []).some((m) => String(m.text).includes('v1 冒烟 你好')), JSON.stringify({ sid: curDefault.json.sessionId, n: curDefault.json.messages?.length }))
  const badSwitch = await api('/api/v1/sessions/not-exist/switch', { method: 'POST', token, body: {} })
  check('切换不存在会话 404', badSwitch.status === 404, JSON.stringify(badSwitch.json))

  // ---- 人设 / 设置 / 账号 / 心情 / 设备 / 工具 ----
  const personaPut = await api('/api/v1/persona', { method: 'PUT', token, body: { persona: '测试人设 v1', statusStyle: 'cat', statusSuffix: '' } })
  const personaGet = await api('/api/v1/persona', { token })
  check('persona 读写', personaPut.status === 200 && personaGet.json.persona === '测试人设 v1' && personaGet.json.status?.style === 'cat', JSON.stringify(personaGet.json))

  const set0 = await api('/api/v1/settings', { token })
  check('settings 默认值 + models 数组', set0.json.settings?.testMode !== false && Array.isArray(set0.json.models))
  const set1 = await api('/api/v1/settings', { method: 'PUT', token, body: { assistantName: '测试助手' } })
  const set2 = await api('/api/v1/settings', { token })
  check('settings 写入并读回', set1.json.settings?.assistantName === '测试助手' && set2.json.settings?.assistantName === '测试助手')

  // ---- 语音回复（TTS + 音频文件消息） ----
  const vSet = await api('/api/v1/settings', { method: 'PUT', token, body: { voiceReply: true } })
  check('语音回复开关写入', vSet.json.settings?.voiceReply === true)
  const sinceVoice = conn.events.length
  const vSend = await api('/api/v1/session/message', { method: 'POST', token, body: { text: '<voice>喵～语音回复测试</voice>正文说明', clientMessageId: 'cm-v1-voice' } })
  check('语音回复消息发送', vSend.json.ok === true, JSON.stringify(vSend.json))
  const gotVoiceFile = await waitFor(() => conn.events.slice(sinceVoice).some((e) => e.type === 'file' && e.kind === 'audio'), 15000)
  const voiceEv = conn.events.slice(sinceVoice).find((e) => e.type === 'file' && e.kind === 'audio') || {}
  const voiceAssistant = conn.events.slice(sinceVoice).find((e) => e.type === 'assistant')
  check('语音回复：文字只留标签外正文', gotVoiceFile && String(voiceAssistant?.text || '').includes('正文说明') && !String(voiceAssistant?.text || '').includes('<voice>') && !String(voiceAssistant?.text || '').includes('喵～语音回复测试'), JSON.stringify(voiceAssistant))
  check('语音回复：WS file 事件（音频 + 媒体地址）', voiceEv.kind === 'audio' && String(voiceEv.fileName).startsWith('语音回复_') && String(voiceEv.url).includes('/api/v1/media/') && voiceEv.size === fakeWav.length, JSON.stringify(voiceEv))
  check('语音回复：TTS 收到口语段与鉴权', ttsRequests.length >= 1 && ttsRequests[0].auth === 'Bearer smoke-speech-key' && ttsRequests[0].body.model === 'qwen-tts-smoke' && ttsRequests[0].body.input.voice === 'smoke-voice' && ttsRequests[0].body.input.text === '喵～语音回复测试', JSON.stringify(ttsRequests[0]))
  const voiceDownload = await fetch(`${base}${voiceEv.url}`)
  const voiceBytes = Buffer.from(await voiceDownload.arrayBuffer())
  check('语音回复：音频文件可下载且内容一致', voiceDownload.status === 200 && voiceBytes.equals(fakeWav), `${voiceDownload.status} ${voiceBytes.length}`)
  const curVoice = await api('/api/v1/session/current', { token })
  const voiceMsg = (curVoice.json.messages || []).find((m) => m.role === 'bot' && Array.isArray(m.attachments) && m.attachments.some((a) => a.kind === 'audio'))
  check('语音回复：会话历史含音频附件消息', !!voiceMsg && voiceMsg.attachments[0].fileName.startsWith('语音回复_') && voiceMsg.attachments[0].mediaId, JSON.stringify(voiceMsg))
  await api('/api/v1/settings', { method: 'PUT', token, body: { voiceReply: false } })

  // ---- 多模态：入站图片理解 / 语音转写；出站图片·语音·视频生成 ----
  // 1) 用户发图片 → 自动图片理解 → 模型上下文里能读到图片理解结果
  const upImage = await api('/api/v1/upload', {
    method: 'POST',
    token,
    headers: { 'x-file-name': encodeURIComponent('小狗.png'), 'content-type': 'image/png' },
    rawBody: Buffer.from('fake-user-png'),
  })
  check('多模态：图片上传保留 image/png', upImage.status === 200 && upImage.json.mime === 'image/png', JSON.stringify(upImage.json))
  const sinceImgMsg = conn.events.length
  await api('/api/v1/session/message', { method: 'POST', token, body: { text: '这是什么狗', attachmentIds: [upImage.json.id], clientMessageId: 'cm-v1-img' } })
  const gotImgReply = await waitFor(() => conn.events.slice(sinceImgMsg).some((e) => e.type === 'assistant' && String(e.text || '').includes('这是一只柴犬')), 15000)
  check('多模态：发图片 → 图片理解结果进模型上下文', gotImgReply, JSON.stringify(conn.events.slice(sinceImgMsg).filter((e) => e.type === 'assistant')))
  const curImg = await api('/api/v1/session/current', { token })
  const userImgMsg = (curImg.json.messages || []).find((m) => m.role === 'user' && Array.isArray(m.attachments) && m.attachments.some((a) => a.mediaId === upImage.json.id))
  check('多模态：用户图片消息附件 kind=image', userImgMsg?.attachments?.[0]?.kind === 'image' && userImgMsg?.attachments?.[0]?.mime === 'image/png', JSON.stringify(userImgMsg?.attachments))

  // 2) 用户发语音（m4a）→ 自动转写 → 模型上下文里能读到转写结果
  const upVoice = await api('/api/v1/upload', {
    method: 'POST',
    token,
    headers: { 'x-file-name': encodeURIComponent(`语音_${Date.now()}.m4a`), 'content-type': 'audio/mp4' },
    rawBody: Buffer.from('fake-user-m4a'),
  })
  check('多模态：语音上传保留 audio/mp4', upVoice.status === 200 && upVoice.json.mime === 'audio/mp4', JSON.stringify(upVoice.json))
  const sinceVoiceIn = conn.events.length
  await api('/api/v1/session/message', { method: 'POST', token, body: { text: '', attachmentIds: [upVoice.json.id], clientMessageId: 'cm-v1-voice-in' } })
  const gotVoiceInput = await waitFor(() => conn.events.slice(sinceVoiceIn).some((e) => e.type === 'assistant' && String(e.text || '').includes('今天天气不错')), 15000)
  check('多模态：发语音 → 转写结果进模型上下文', gotVoiceInput, JSON.stringify(conn.events.slice(sinceVoiceIn).filter((e) => e.type === 'assistant')))
  const curVoiceIn = await api('/api/v1/session/current', { token })
  const userVoiceMsg = (curVoiceIn.json.messages || []).find((m) => m.role === 'user' && Array.isArray(m.attachments) && m.attachments.some((a) => a.mediaId === upVoice.json.id))
  check('多模态：用户语音消息附件 kind=audio', userVoiceMsg?.attachments?.[0]?.kind === 'audio' && userVoiceMsg?.attachments?.[0]?.mime === 'audio/mp4', JSON.stringify(userVoiceMsg?.attachments))

  // 3) AI 发图片（image.generate 工具）
  const sinceImgTool = conn.events.length
  await api('/api/v1/session/message', { method: 'POST', token, body: { text: '[tool:image.generate]画一只猫', clientMessageId: 'cm-v1-gen-img' } })
  const gotImgFile = await waitFor(() => conn.events.slice(sinceImgTool).some((e) => e.type === 'file' && e.kind === 'image'), 15000)
  const imgEv = conn.events.slice(sinceImgTool).find((e) => e.type === 'file' && e.kind === 'image') || {}
  check('多模态：image.generate → WS file 事件（图片）', gotImgFile && imgEv.isImage === true && String(imgEv.fileName).startsWith('图片_') && imgEv.mime === 'image/png' && String(imgEv.url).includes('/api/v1/media/'), JSON.stringify(imgEv))
  const imgDl = await fetch(base + imgEv.url)
  const imgDlBytes = Buffer.from(await imgDl.arrayBuffer())
  check('多模态：生成的图片可下载且内容一致', imgDl.status === 200 && imgDlBytes.equals(fakeGenImage), `${imgDl.status} ${imgDlBytes.length}`)
  const imgRange = await fetch(base + imgEv.url, { headers: { range: 'bytes=0-3' } })
  const imgRangeBytes = Buffer.from(await imgRange.arrayBuffer())
  check('多模态：媒体接口支持 Range（206）', imgRange.status === 206 && imgRange.headers.get('content-range') === `bytes 0-3/${fakeGenImage.length}` && imgRangeBytes.equals(fakeGenImage.subarray(0, 4)), `${imgRange.status} ${imgRange.headers.get('content-range')}`)
  const curGenImg = await api('/api/v1/session/current', { token })
  const genImgMsg = (curGenImg.json.messages || []).find((m) => m.role === 'bot' && Array.isArray(m.attachments) && m.attachments.some((a) => a.kind === 'image' && a.fileName === imgEv.fileName))
  check('多模态：生成图片落入会话助手附件消息', !!genImgMsg && genImgMsg.attachments[0].mediaId === imgEv.id, JSON.stringify(genImgMsg))

  // 4) AI 发语音（speech.generate 工具）
  const sinceSpeechTool = conn.events.length
  await api('/api/v1/session/message', { method: 'POST', token, body: { text: '[tool:speech.generate]喵～听得到吗', clientMessageId: 'cm-v1-gen-speech' } })
  const gotSpeechFile = await waitFor(() => conn.events.slice(sinceSpeechTool).some((e) => e.type === 'file' && e.kind === 'audio'), 15000)
  const speechEv = conn.events.slice(sinceSpeechTool).find((e) => e.type === 'file' && e.kind === 'audio') || {}
  check('多模态：speech.generate → WS file 事件（音频）', gotSpeechFile && speechEv.isImage === false && String(speechEv.fileName).startsWith('语音_') && speechEv.mime === 'audio/wav', JSON.stringify(speechEv))
  const speechDl = await fetch(base + speechEv.url)
  const speechDlBytes = Buffer.from(await speechDl.arrayBuffer())
  check('多模态：生成的语音可下载且内容一致', speechDl.status === 200 && speechDlBytes.equals(fakeWav), `${speechDl.status} ${speechDlBytes.length}`)
  check('多模态：speech.generate TTS 请求带朗读文本', ttsRequests.some((r) => r.body.input?.text === '喵～听得到吗'), JSON.stringify(ttsRequests.at(-1)?.body))

  // 5) AI 发视频（video.generate 工具）
  const sinceVideoTool = conn.events.length
  await api('/api/v1/session/message', { method: 'POST', token, body: { text: '[tool:video.generate]一只猫在草地上散步', clientMessageId: 'cm-v1-gen-video' } })
  const gotVideoFile = await waitFor(() => conn.events.slice(sinceVideoTool).some((e) => e.type === 'file' && e.kind === 'video'), 15000)
  const videoEv = conn.events.slice(sinceVideoTool).find((e) => e.type === 'file' && e.kind === 'video') || {}
  check('多模态：video.generate → WS file 事件（视频）', gotVideoFile && videoEv.isImage === false && String(videoEv.fileName).startsWith('视频_') && videoEv.mime === 'video/mp4', JSON.stringify(videoEv))
  const videoDl = await fetch(base + videoEv.url)
  const videoDlBytes = Buffer.from(await videoDl.arrayBuffer())
  check('多模态：生成的视频可下载且内容一致', videoDl.status === 200 && videoDlBytes.equals(fakeGenVideo), `${videoDl.status} ${videoDlBytes.length}`)
  const curGenVideo = await api('/api/v1/session/current', { token })
  const genVideoMsg = (curGenVideo.json.messages || []).find((m) => m.role === 'bot' && Array.isArray(m.attachments) && m.attachments.some((a) => a.kind === 'video'))
  check('多模态：生成视频落入会话助手附件消息', !!genVideoMsg && genVideoMsg.attachments[0].mediaId === videoEv.id, JSON.stringify(genVideoMsg))

  // ---- 模型与能力（设置） ----
  const modelCreate = await api('/api/v1/settings/models', { method: 'POST', token, body: { capability: 'chat', rawConfig: { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ANTHROPIC_AUTH_TOKEN: 'sk-smoke-secret' }, model: 'smoke-llm' }, contextWindow: 200000 } })
  const mId = modelCreate.json.model?.id
  check('v1 创建原始 LLM 模型配置', modelCreate.status === 200 && !!mId && modelCreate.json.model.raw === true && modelCreate.json.model.hasKey === true && modelCreate.json.model.contextWindow === 200000, JSON.stringify(modelCreate.json))
  check('v1 模型配置不回传密钥', !JSON.stringify(modelCreate.json).includes('sk-smoke-secret'))
  const modelList = await api('/api/v1/settings/models', { token })
  check('v1 模型列表含新建模型', Array.isArray(modelList.json.models) && modelList.json.models.some((m) => m.id === mId && m.name === 'smoke-llm'))
  const settingsWithModels = await api('/api/v1/settings', { token })
  check('settings 返回模型列表', (settingsWithModels.json.models || []).some((m) => m.id === mId))
  const modelEdit = await api(`/api/v1/settings/models/${encodeURIComponent(mId)}`, { method: 'PUT', token, body: { capability: 'chat', name: '改个名', enabled: true, contextWindow: 300000 } })
  check('v1 编辑模型元数据保留原配置', modelEdit.json.model?.name === '改个名' && modelEdit.json.model?.hasKey === true && modelEdit.json.model?.contextWindow === 300000, JSON.stringify(modelEdit.json))
  const modelTest = await api(`/api/v1/settings/models/${encodeURIComponent(mId)}/test`, { method: 'POST', token })
  check('v1 模型测试连接返回结果', typeof modelTest.json.ok === 'boolean' && (modelTest.json.ok === true || typeof modelTest.json.error === 'string'), JSON.stringify(modelTest.json))
  const modelOther = await api('/api/v1/settings/models', { method: 'POST', token, body: { capability: 'image', name: '生图', provider: 'openai', baseUrl: 'https://example.com', model: 'img-1', apiKey: 'sk-img' } })
  check('v1 创建能力模型（非对话）', modelOther.json.model?.capability === 'image' && modelOther.json.model?.hasKey === true && modelOther.json.model?.apiKey === undefined, JSON.stringify(modelOther.json))
  const modelBad = await api('/api/v1/settings/models', { method: 'POST', token, body: { capability: 'chat', rawConfig: 'not-json' } })
  check('v1 非法模型配置明确报错', modelBad.status === 400 && typeof modelBad.json.error === 'string', JSON.stringify(modelBad.json))
  await api(`/api/v1/settings/models/${encodeURIComponent(mId)}`, { method: 'DELETE', token })
  const modelDel2 = await api(`/api/v1/settings/models/${encodeURIComponent(modelOther.json.model.id)}`, { method: 'DELETE', token })
  const modelAfter = await api('/api/v1/settings/models', { token })
  check('v1 删除模型', modelDel2.json.ok === true && modelAfter.json.models.length === 0, JSON.stringify(modelAfter.json))

  // ---- 天权 App 更新（发布 / 版本查询 / 公开下载） ----
  const ver0 = await api('/api/v1/app/version', { token })
  check('app/version 未发布时为空', ver0.status === 200 && ver0.json.version === '' && ver0.json.url === '', JSON.stringify(ver0.json))
  const fakeApk = path.join(tmp, 'fake-app.apk')
  fs.writeFileSync(fakeApk, Buffer.from('fake apk bytes for smoke'))
  const rel = publishAppRelease(config.paths.dataDir, { apkPath: fakeApk, version: '9.9.9', versionCode: 999 })
  const ver1 = await api('/api/v1/app/version', { token })
  check('app/version 返回版本信息', ver1.json.ok === true && ver1.json.version === '9.9.9' && ver1.json.versionCode === 999 && ver1.json.sha256 === rel.sha256 && ver1.json.url === '/api/v1/app/download' && ver1.json.size > 0, JSON.stringify(ver1.json))
  const dl = await fetch(`${base}/api/v1/app/download`)
  const dlBuf = Buffer.from(await dl.arrayBuffer())
  check('app/download 公开下载且 sha256 一致', dl.status === 200 && crypto.createHash('sha256').update(dlBuf).digest('hex') === rel.sha256, `${dl.status} ${dlBuf.length}`)
  const mePut = await api('/api/v1/me', { method: 'PUT', token, body: { nickname: '芙芙' } })
  check('me 改名', mePut.json.nickname === '芙芙')
  const mood = await api('/api/v1/mood', { token })
  check('mood 返回状态机字段', typeof mood.json.mood === 'number' && typeof mood.json.energy === 'number' && typeof mood.json.affection === 'number' && typeof mood.json.label === 'string', JSON.stringify(mood.json))
  const devicesRes = await api('/api/v1/devices', { token })
  check('devices 数组', Array.isArray(devicesRes.json.devices))
  const toolsRes = await api('/api/v1/tools', { token })
  check('tools 列出内置工具', Array.isArray(toolsRes.json.tools) && toolsRes.json.tools.some((t) => t.id === 'memory.add' && t.source === 'system' && t.class === 'jarvis' && !!t.summary))
  check('tools 列出外接工具（内置 android_*）', toolsRes.json.tools.some((t) => t.id === 'android_location' && t.class === 'external' && t.provider === 'android-native' && t.enabled === true)
    && toolsRes.json.tools.some((t) => t.id === 'android_notification' && t.enabled === false))
  const toolsQ = await api('/api/v1/tools?q=memory', { token })
  check('tools 搜索过滤', toolsQ.json.tools.length > 0 && toolsQ.json.tools.every((t) => `${t.id} ${t.name} ${t.summary} ${t.description}`.toLowerCase().includes('memory')))
  const toolOne = await api('/api/v1/tools/memory.add', { token })
  check('tools/:id 详情（含 config/hasSecrets）', toolOne.json.tool?.id === 'memory.add' && Array.isArray(toolOne.json.tool?.configFields) && typeof toolOne.json.tool?.hasSecrets === 'object')
  const toolPut = await api('/api/v1/tools/memory.add', { method: 'PUT', token, body: { enabled: false } })
  check('tools 启停（停用）', toolPut.status === 200 && toolPut.json.tool?.enabled === false)
  const toolPutBack = await api('/api/v1/tools/memory.add', { method: 'PUT', token, body: { enabled: true } })
  check('tools 启停（恢复）', toolPutBack.status === 200 && toolPutBack.json.tool?.enabled === true)
  const tool404 = await api('/api/v1/tools/not-exist-tool', { token })
  check('tools/:id 不存在 404', tool404.status === 404)
  const toolStatus = await api('/api/v1/tools/android_app_status', { method: 'PUT', token, body: { enabled: true } })
  check('外接工具 android_app_status 已接入可启用', toolStatus.status === 200 && toolStatus.json.tool?.available === true && toolStatus.json.tool?.enabled === true)
  const toolExtCfg = await api('/api/v1/tools/android_location', { method: 'PUT', token, body: { config: { x: '1' } } })
  check('外接工具配置不可在设置页改 403', toolExtCfg.status === 403)
  const ledger = await api('/api/v1/ledger', { token })
  check('ledger 空月形状', /^\d{4}-\d{2}$/.test(ledger.json.month) && Array.isArray(ledger.json.entries) && ledger.json.summary?.expense === 0 && ledger.json.budget?.monthly === 0)
  // 写入一条当月账目（对齐 Jarvis 账目结构）→ 账本视图返回汇总/分类/预算/明细
  const ledgerUserDir = path.join(config.paths.dataDir, 'users', setup.json.data.user.id, 'app')
  fs.mkdirSync(ledgerUserDir, { recursive: true })
  const nowIso = new Date().toISOString()
  fs.writeFileSync(path.join(ledgerUserDir, 'ledger.json'), JSON.stringify({
    version: 1,
    updatedAt: nowIso,
    entries: [
      { id: 'led_smoke_1', time: nowIso, amount: 12.5, direction: 'expense', merchant: '美团', channel: 'wechat', channelLabel: '微信支付', category: '餐饮', detail: '外卖', sources: [{ kind: 'payment_notification', app: '微信' }] },
      { id: 'led_smoke_2', time: nowIso, amount: 5, direction: 'income', merchant: '退款', channel: 'manual', channelLabel: '手动', category: '其他', detail: '', sources: [{ kind: 'manual' }] },
    ],
    recentEvents: [],
    budget: { monthly: 10, alertedMonth: '' },
  }), 'utf8')
  const ledgerData = await api('/api/v1/ledger', { token })
  check('ledger 返回账目汇总/分类/预算/明细', ledgerData.json.summary?.expense === 12.5 && ledgerData.json.summary?.income === 5 && ledgerData.json.summary?.count === 2 && ledgerData.json.summary?.byCategory?.餐饮?.total === 12.5 && ledgerData.json.entries?.length === 2 && ledgerData.json.budget?.exceeded === true && ledgerData.json.budget?.spent === 12.5 && ledgerData.json.months?.includes(ledgerData.json.month), JSON.stringify(ledgerData.json))
  const ledgerOther = await api('/api/v1/ledger?month=2000-01', { token })
  check('ledger 指定无账目月份返回空月', ledgerOther.json.month === '2000-01' && ledgerOther.json.entries?.length === 0 && ledgerOther.json.summary?.expense === 0, JSON.stringify(ledgerOther.json))

  // ---- 日程 / 定时任务 ----
  const tasks0 = await api('/api/v1/tasks', { token })
  check('tasks 返回 now/schedules/crons', !!tasks0.json.now && Array.isArray(tasks0.json.schedules) && Array.isArray(tasks0.json.crons))

  const schCreate = await api('/api/v1/schedules', { method: 'POST', token, body: { title: 'v1 日程', startAt: '2026-12-27 10:00', remindBeforeMinutes: 5, notes: '备注', priority: 'high', estimatedMinutes: 45 } })
  const sid = schCreate.json.schedule?.id
  check('v1 创建日程', !!sid && schCreate.json.schedule.title === 'v1 日程' && schCreate.json.schedule.priority === 'high' && schCreate.json.schedule.estimatedMinutes === 45 && !!schCreate.json.schedule.expectedDoneAt && schCreate.json.schedule.confirmCount === 0, JSON.stringify(schCreate.json))
  const schDone = await api(`/api/v1/schedules/${sid}`, { method: 'PUT', token, body: { status: 'done' } })
  check('v1 日程标记完成', schDone.json.schedule?.status === 'done')

  const cronCreate = await api('/api/v1/crons', { method: 'POST', token, body: { id: 'v1-cron', summary: 'v1 定时', prompt: 'v1 定时任务', enabled: true, schedule: { hour: 9, minute: 30 } } })
  check('v1 创建定时任务', cronCreate.status === 200 && cronCreate.json.cron?.id === 'v1-cron' && cronCreate.json.cron.scheduleText === '每天 09:30', JSON.stringify(cronCreate.json))
  const tasks1 = await api('/api/v1/tasks', { token })
  check('tasks 含新建日程与定时', tasks1.json.schedules.some((s) => s.id === sid && s.status === 'done') && tasks1.json.crons.some((c) => c.id === 'v1-cron' && c.summary === 'v1 定时' && c.enabled === true))
  const cronToggle = await api('/api/v1/crons/v1-cron', { method: 'PUT', token, body: { enabled: false } })
  check('v1 停用定时任务', cronToggle.json.cron?.enabled === false)
  const cronArchive = await api('/api/v1/crons/v1-cron/archive?limit=20', { token })
  check('v1 定时任务记录接口', Array.isArray(cronArchive.json.records))
  // 定时规则 8 类：每天 / 每周 / 每月 / 每小时 / 一次性 / 空闲触发 / 每日随机（入睡·起床）
  const cronMonthly = await api('/api/v1/crons', { method: 'POST', token, body: { summary: '每月', prompt: '每月任务', schedule: { dayOfMonth: 15, hour: 8, minute: 5 } } })
  check('v1 每月规则', cronMonthly.status === 200 && cronMonthly.json.cron?.scheduleText === '每月15日 08:05' && cronMonthly.json.cron?.schedule?.dayOfMonth === 15, JSON.stringify(cronMonthly.json))
  const cronHourly = await api('/api/v1/crons', { method: 'POST', token, body: { summary: '每小时', prompt: '每小时任务', schedule: { minute: 20 } } })
  check('v1 每小时规则', cronHourly.status === 200 && cronHourly.json.cron?.scheduleText === '每小时 :20' && cronHourly.json.cron?.schedule?.minute === 20 && cronHourly.json.cron?.schedule?.hour === undefined && !!cronHourly.json.cron?.nextRunAt, JSON.stringify(cronHourly.json))
  const cronOnce = await api('/api/v1/crons', { method: 'POST', token, body: { summary: '一次性', prompt: '一次性任务', schedule: { at: '2027-01-01 09:00' } } })
  check('v1 一次性规则', cronOnce.status === 200 && cronOnce.json.cron?.scheduleText === '一次性 2027-01-01 09:00' && typeof cronOnce.json.cron?.schedule?.at === 'number' && cronOnce.json.cron?.nextRunAt === '2027-01-01T01:00:00.000Z', JSON.stringify(cronOnce.json))
  const cronIdle = await api('/api/v1/crons', { method: 'POST', token, body: { summary: '空闲', prompt: '空闲任务', schedule: { idleHours: 2, refireHours: 4 } } })
  check('v1 空闲触发规则', cronIdle.status === 200 && cronIdle.json.cron?.scheduleText === '空闲2小时触发，之后每4小时' && cronIdle.json.cron?.schedule?.idleHours === 2 && cronIdle.json.cron?.schedule?.refireHours === 4, JSON.stringify(cronIdle.json))
  const cronWake = await api('/api/v1/crons', { method: 'POST', token, body: { summary: '随机起床', prompt: '随机起床任务', schedule: { dailyRandom: 'wake' } } })
  check('v1 随机起床规则', cronWake.status === 200 && cronWake.json.cron?.scheduleText === '每天随机时刻（起床）' && cronWake.json.cron?.schedule?.dailyRandom === 'wake' && !!cronWake.json.cron?.nextRunAt, JSON.stringify(cronWake.json))
  const cronSleep = await api('/api/v1/crons', { method: 'POST', token, body: { summary: '随机入睡', prompt: '随机入睡任务', schedule: { dailyRandom: 'sleep-start' } } })
  check('v1 随机入睡规则', cronSleep.status === 200 && cronSleep.json.cron?.scheduleText === '每天随机时刻（入睡）' && cronSleep.json.cron?.schedule?.dailyRandom === 'sleep-start', JSON.stringify(cronSleep.json))
  const cronReschedule = await api(`/api/v1/crons/${cronHourly.json.cron.id}`, { method: 'PUT', token, body: { schedule: { dayOfWeek: 1, hour: 7, minute: 15 } } })
  check('v1 修改定时规则为每周', cronReschedule.status === 200 && cronReschedule.json.cron?.scheduleText === '每周一 07:15' && cronReschedule.json.cron?.schedule?.dayOfWeek === 1, JSON.stringify(cronReschedule.json))
  const cronBad = await api('/api/v1/crons', { method: 'POST', token, body: { prompt: 'x', schedule: { minute: 99 } } })
  check('v1 非法定时规则明确报错', cronBad.status === 400 && typeof cronBad.json.error === 'string', JSON.stringify(cronBad.json))
  for (const c of [cronMonthly, cronHourly, cronOnce, cronIdle, cronWake, cronSleep]) {
    if (c.json.cron?.id) await api(`/api/v1/crons/${encodeURIComponent(c.json.cron.id)}`, { method: 'DELETE', token })
  }
  const cronDel = await api('/api/v1/crons/v1-cron', { method: 'DELETE', token })
  check('v1 删除定时任务', cronDel.json.ok === true)
  const schDel = await api(`/api/v1/schedules/${sid}`, { method: 'DELETE', token })
  check('v1 删除日程', schDel.json.ok === true)

  // ---- 审批（mock 触发 requireApprovalTools 里的 exec.run） ----
  const appr = await api('/api/v1/admin/approvals', { token })
  check('v1 审批列表', Array.isArray(appr.json.approvals))
  const sinceAppr = conn.events.length
  await api('/api/v1/session/message', { method: 'POST', token, body: { text: '[tool:exec.run] echo hi', clientMessageId: 'cm-v1-approval' } })
  const gotAsk = await waitFor(() => conn.events.slice(sinceAppr).some((e) => e.type === 'approval_request' && e.approval?.id), 8000)
  const ask = conn.events.slice(sinceAppr).find((e) => e.type === 'approval_request')
  const pend = await api('/api/v1/admin/approvals', { token })
  check('WS 推送 approval_request + REST 列表有该审批', gotAsk && !!ask?.approval?.summary && !!ask?.approval?.expiresAt && pend.json.approvals.some((a) => a.id === ask.approval.id), JSON.stringify({ ask: ask?.approval, pend: pend.json }))
  const decide = await api(`/api/v1/admin/approvals/${encodeURIComponent(ask?.approval?.id || '')}/decide`, { method: 'POST', token, body: { decision: 'allow' } })
  check('v1 审批决策 allow 成功', decide.status === 200 && decide.json.ok === true, JSON.stringify(decide.json))
  check('审批后回合完成', await waitFor(() => conn.events.slice(sinceAppr).some((e) => e.type === 'turn_status' && e.state === 'done'), 8000))

  // ---- 用量 ----
  const now = new Date()
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString()
  const to = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).toISOString()
  const range = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`
  const usage0 = await api(`/api/v1/usage/summary?${range}&messageLimit=20`, { token })
  const sum = usage0.json.summary
  check('v1 用量汇总', !!sum && sum.messageTotal >= 1 && sum.llmCalls >= 1 && Array.isArray(sum.messages) && sum.messages.length >= 1, JSON.stringify(sum && { ...sum, messages: undefined }))
  check('v1 用量汇总有 token', (sum?.inputTokens || 0) > 0 && (sum?.outputTokens || 0) > 0 && sum?.pricing === null)
  const pricePut = await api('/api/v1/usage/pricing', { method: 'PUT', token, body: { input: 2, output: 8, cacheRead: 0.04, cacheWrite: 2, currency: 'CNY' } })
  check('v1 保存用量价格', pricePut.json.pricing?.currency === 'CNY' && pricePut.json.pricing.input === 2)
  const usage1 = await api(`/api/v1/usage/summary?${range}`, { token })
  check('v1 用量汇总带估算费用', typeof usage1.json.summary?.estimatedCost === 'number' && usage1.json.summary.estimatedCost > 0, JSON.stringify({ cost: usage1.json.summary?.estimatedCost }))
  const um = await api(`/api/v1/usage/messages?${range}&limit=20`, { token })
  const turnId = um.json.messages?.[0]?.turnId
  check('v1 用量明细列表', Array.isArray(um.json.messages) && um.json.messages.length >= 1 && !!turnId, JSON.stringify(um.json))
  const umd = await api(`/api/v1/usage/message?turnId=${encodeURIComponent(turnId || '')}`, { token })
  check('v1 单轮用量明细', Array.isArray(umd.json.records) && umd.json.records.length === 1)

  const usagePath = path.join(tmp, 'data', 'users', me.json.userId, 'app', 'usage')
  const usageBackup = `${usagePath}.backup`
  fs.renameSync(usagePath, usageBackup)
  try {
    const missingUsage = await api(`/api/v1/usage/summary?${range}`, { token })
    check('v1 用量目录不存在时返回空汇总', missingUsage.status === 200 && missingUsage.json.summary?.messageTotal === 0, JSON.stringify(missingUsage.json))
    fs.writeFileSync(usagePath, 'not a directory')
    const unreadableUsage = await api(`/api/v1/usage/summary?${range}`, { token })
    check('v1 用量目录读取故障返回 500', unreadableUsage.status === 500 && /读取用量目录失败/.test(unreadableUsage.json.error), JSON.stringify(unreadableUsage.json))
  } finally {
    fs.rmSync(usagePath, { force: true })
    fs.renameSync(usageBackup, usagePath)
  }

  // ---- 附件上传 / 媒体 / 带附件消息 ----
  const fileBuffer = Buffer.from('v1 附件内容 hello', 'utf8')
  const up = await api('/api/v1/upload', {
    method: 'POST',
    token,
    headers: { 'x-file-name': encodeURIComponent('测试附件.txt'), 'content-type': 'text/plain' },
    rawBody: fileBuffer,
  })
  check('v1 上传附件', up.status === 200 && !!up.json.id && up.json.fileName === '测试附件.txt' && up.json.size === fileBuffer.length, JSON.stringify(up.json))
  const mediaRes = await fetch(base + up.json.url)
  const mediaText = await mediaRes.text()
  check('v1 媒体地址可下载（query token）', mediaRes.status === 200 && mediaText === 'v1 附件内容 hello', `${mediaRes.status} ${mediaText.slice(0, 40)}`)

  const sentAtt = await api('/api/v1/session/message', { method: 'POST', token, body: { text: '', attachmentIds: [up.json.id], clientMessageId: 'cm-v1-att' } })
  const attShown = sentAtt.json.ok === true && await waitFor(async () => {
    const cur = await api('/api/v1/session/current', { token })
    return (cur.json.messages || []).some((m) => m.role === 'user' && Array.isArray(m.attachments) && m.attachments.some((a) => a.mediaId === up.json.id))
  }, 10000)
  check('v1 带附件消息进入会话（attachments 回显）', attShown)

  // ---- 兜底与原生兼容 ----
  const nf = await api('/api/v1/nope', { token })
  check('v1 未知接口 404 JSON', nf.status === 404 && typeof nf.json.error === 'string')
  const native = await api('/api/session/current', { token: polarisToken })
  check('Polaris 原生 /api/session/current 仍可用', native.json.ok === true)

  // ---- v1 WS 也转发 task.* 通知事件（安卓端后台任务通知用） ----
  const sinceTask = conn.events.length
  const bg = await api('/api/tasks', { method: 'POST', token: polarisToken, body: { prompt: '后台任务通知冒烟' } })
  check('原生 /api/tasks 创建后台任务', bg.json.ok === true, JSON.stringify(bg.json))
  check('v1 WS 收到 task.finished 事件', await waitFor(() => conn.events.slice(sinceTask).some((e) => e.type === 'task.finished' && e.task?.prompt === '后台任务通知冒烟'), 12000))
} catch (err) {
  console.error('冒烟异常：', err)
  console.log(logs.slice(-3000))
  failed += 1
} finally {
  try { conn?.ws?.close() } catch {}
  child.kill('SIGTERM')
  await sleep(600)
  try { child.kill('SIGKILL') } catch {}
  try { ttsServer.close() } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  console.log(`\n结果：${passed} passed, ${failed} failed`)
  if (failed) process.exitCode = 1
}

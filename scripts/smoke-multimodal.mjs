/**
 * 多模态能力（D1）冒烟（秒级，不启动服务；用本地假服务）：
 *   - 配置判定：按 apiKeyEnv 读 Key，未配置返回 false
 *   - 图片理解：OpenAI 兼容 chat/completions（model / image_url data URI / 文本 prompt / 鉴权头）
 *   - 语音转写：multimodal-generation（input_audio data URI / format 参数）
 *   - 图片生成：multimodal-generation（返回图片地址 → 下载）
 *   - 媒体类型：扩展名/MIME → mime 与 kind（音频/视频/图片）
 *   - 对话入站附件：_describeAttachments 把图片理解 / 语音转写拼成给模型的说明；未配置时给不可用说明
 *   - 生成工具：image.generate（含参考图 imageId）/ video.generate（异步任务轮询）/ speech.generate
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  isCapabilityConfigured,
  understandImage,
  transcribeAudio,
  generateImage,
} from '../service/core/multimodal.mjs'
import { ConversationService } from '../service/core/conversation.mjs'
import { mimeOfName, kindOfFile, kindOfMime } from '../service/core/media-type.mjs'
import { FileStore } from '../service/core/files.mjs'
import { ToolRegistry } from '../service/core/tools.mjs'

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

const pngBytes = Buffer.from('fake-png-image-bytes')
const genBytes = Buffer.from('fake-generated-png')
const ttsBytes = Buffer.from('RIFF-fake-tts-wav')
const videoBytes = Buffer.from('fake-mp4-video-bytes')
const requests = []
const imageFailures = new Map()
let videoPolls = 0
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    let json = {}
    try { json = JSON.parse(body || '{}') } catch {}
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', headers: req.headers, body: json })

    if (req.method === 'POST' && req.url === '/compatible-mode/v1/chat/completions') {
      if (String(json.messages?.[0]?.content?.[1]?.text || '').includes('触发错误')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'bad image' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ model: json.model, choices: [{ message: { content: '这是一只猫' } }], usage: { input_tokens: 1 } }))
      return
    }
    if (req.method === 'POST' && req.url === '/images/generations') {
      const remaining = imageFailures.get(json.model) || 0
      if (remaining > 0) {
        imageFailures.set(json.model, remaining - 1)
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'temporary image failure' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ created: 1, data: [{ b64_json: genBytes.toString('base64'), mime_type: 'image/png' }], model: json.model }))
      return
    }
    if (req.method === 'POST' && req.url === '/images/edits') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ created: 1, data: [{ b64_json: genBytes.toString('base64'), mime_type: 'image/png' }], model: 'gpt-image-smoke' }))
      return
    }
    if (req.method === 'POST' && req.url === '/api/v1/services/aigc/multimodal-generation/generation') {
      if (json.input?.messages?.[0]?.content?.[0]?.type === 'input_audio') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ output: { text: '今天天气不错' } }))
        return
      }
      const remaining = imageFailures.get(json.model) || 0
      if (remaining > 0) {
        imageFailures.set(json.model, remaining - 1)
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 'TEMP_FAIL', message: 'temporary image failure' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ output: { choices: [{ message: { content: [{ image: `http://127.0.0.1:${port}/gen.png` }] } }] } }))
      return
    }
    if (req.method === 'POST' && req.url === '/api/v1/services/audio/tts/SpeechSynthesizer') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ output: { audio: { data: `data:audio/wav;base64,${ttsBytes.toString('base64')}` } } }))
      return
    }
    if (req.method === 'POST' && req.url === '/api/v1/services/aigc/video-generation/video-synthesis') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ output: { task_id: 'task-smoke-1' } }))
      return
    }
    if (req.method === 'GET' && req.url === '/api/v1/tasks/task-smoke-1') {
      videoPolls += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      if (videoPolls < 2) {
        res.end(JSON.stringify({ output: { task_status: 'RUNNING' } }))
      } else {
        res.end(JSON.stringify({ output: { task_status: 'SUCCEEDED', video_url: `http://127.0.0.1:${port}/gen.mp4`, duration: 2 } }))
      }
      return
    }
    if (req.method === 'GET' && req.url === '/gen.png') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(genBytes)
      return
    }
    if (req.method === 'GET' && req.url === '/gen.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4' })
      res.end(videoBytes)
      return
    }
    res.writeHead(404).end()
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const base = `http://127.0.0.1:${port}`
process.env.SMOKE_IMG_UNDERSTAND_KEY = 'sk-smoke-img-u'
process.env.SMOKE_SPEECH_UNDERSTAND_KEY = 'sk-smoke-speech-u'
process.env.SMOKE_IMAGE_GEN_KEY = 'sk-smoke-img-gen'
process.env.SMOKE_VIDEO_GEN_KEY = 'sk-smoke-video-gen'
process.env.SMOKE_SPEECH_KEY = 'sk-smoke-speech'

const config = {
  multimodal: {
    imageUnderstanding: { provider: 'aliyun', baseUrl: base, model: 'qwen-vl-smoke', apiKeyEnv: 'SMOKE_IMG_UNDERSTAND_KEY' },
    speechUnderstanding: { provider: 'aliyun', baseUrl: base, model: 'qwen-asr-smoke', apiKeyEnv: 'SMOKE_SPEECH_UNDERSTAND_KEY' },
    imageGeneration: { provider: 'aliyun', baseUrl: base, model: 'qwen-image-smoke', apiKeyEnv: 'SMOKE_IMAGE_GEN_KEY' },
    videoGeneration: { provider: 'aliyun', baseUrl: base, model: 'wan-smoke', apiKeyEnv: 'SMOKE_VIDEO_GEN_KEY', pollIntervalMs: 5 },
  },
  speech: {
    provider: 'aliyun',
    baseUrl: base,
    model: 'qwen-tts-smoke',
    voice: 'smoke-voice',
    format: 'wav',
    sampleRate: 16000,
    apiKeyEnv: 'SMOKE_SPEECH_KEY',
  },
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-mm-'))
const picFile = path.join(tmpDir, 'cat.png')
const voiceFile = path.join(tmpDir, '语音_1.m4a')
fs.writeFileSync(picFile, pngBytes)
fs.writeFileSync(voiceFile, Buffer.from('fake-audio'))

try {
  // ---- 配置判定 ----
  check('已配置图片理解（Key 来自环境变量）', isCapabilityConfigured(config, 'imageUnderstanding') === true)
  check('未配置 Key 视为未配置', isCapabilityConfigured(config, 'videoUnderstanding') === false)
  check('环境变量为空视为未配置', isCapabilityConfigured({ multimodal: { imageUnderstanding: { ...config.multimodal.imageUnderstanding, apiKeyEnv: 'SMOKE_NO_SUCH_KEY' } } }, 'imageUnderstanding') === false)

  // ---- 媒体类型识别 ----
  check('mimeOfName：音频/视频/图片扩展名识别', mimeOfName('语音.m4a') === 'audio/mp4' && mimeOfName('a.wav') === 'audio/wav'
    && mimeOfName('a.mp3') === 'audio/mpeg' && mimeOfName('v.mp4') === 'video/mp4' && mimeOfName('p.png') === 'image/png')
  check('kindOfFile：MIME 优先、文件名兜底', kindOfFile('audio/mp4', 'x.bin') === 'audio'
    && kindOfFile('application/octet-stream', '语音_1.m4a') === 'audio'
    && kindOfFile('application/octet-stream', 'clip.MP4') === 'video'
    && kindOfFile('', '照片.jpg') === 'image'
    && kindOfFile('application/pdf', 'a.pdf') === 'file')
  check('kindOfMime', kindOfMime('image/png') === 'image' && kindOfMime('video/mp4') === 'video'
    && kindOfMime('audio/wav') === 'audio' && kindOfMime('text/plain') === 'file')

  // ---- 图片理解 ----
  const img = await understandImage(config, { buffer: pngBytes, mime: 'image/png', prompt: '这是什么动物' })
  check('图片理解返回文本', img.text === '这是一只猫' && img.model === 'qwen-vl-smoke', JSON.stringify(img))
  const r1 = requests.find((r) => r.url === '/compatible-mode/v1/chat/completions')
  check('图片理解请求符合 OpenAI 兼容协议', r1 && r1.auth === 'Bearer sk-smoke-img-u'
    && r1.body.model === 'qwen-vl-smoke'
    && String(r1.body.messages?.[0]?.content?.[0]?.image_url?.url || '').startsWith('data:image/png;base64,')
    && r1.body.messages?.[0]?.content?.[1]?.text === '这是什么动物', JSON.stringify(r1?.body).slice(0, 200))

  let imgErr = ''
  try { await understandImage(config, { buffer: pngBytes, mime: 'image/png', prompt: '触发错误' }) } catch (err) { imgErr = err.message }
  check('图片理解接口报错抛明确错误', /bad image/.test(imgErr), imgErr)

  // ---- 语音转写 ----
  const asr = await transcribeAudio(config, { buffer: Buffer.from('fake-audio'), fileName: 'voice.m4a', mime: 'audio/mp4' })
  check('语音转写返回文本', asr.text === '今天天气不错', JSON.stringify(asr))
  const r2 = requests.find((r) => r.url === '/api/v1/services/aigc/multimodal-generation/generation' && r.body.model === 'qwen-asr-smoke')
  check('语音转写请求符合 DashScope 协议', r2 && r2.auth === 'Bearer sk-smoke-speech-u'
    && r2.body.input?.messages?.[0]?.content?.[0]?.type === 'input_audio'
    && String(r2.body.input.messages[0].content[0].input_audio?.data || '').startsWith('data:audio/')
    && r2.body.parameters?.format === 'm4a', JSON.stringify(r2?.body).slice(0, 200))

  // ---- 图片生成 ----
  const gen = await generateImage(config, { prompt: '画一只猫' })
  check('图片生成返回图片 Buffer 且主通道成功不降级', gen.buffer.equals(genBytes) && gen.mimeType === 'image/png' && gen.model === 'qwen-image-smoke' && gen.fallback === false && gen.attempts === 1)
  const r3 = requests.find((r) => r.url === '/api/v1/services/aigc/multimodal-generation/generation' && r.body.model === 'qwen-image-smoke')
  check('图片生成请求符合 DashScope 协议', r3 && r3.body.input?.messages?.[0]?.content?.[0]?.text === '画一只猫')

  // ---- 图片生成：OpenAI 兼容 provider ----
  process.env.SMOKE_IMAGE_GEN_OPENAI_KEY = 'sk-smoke-img-gen-openai'
  const openaiCfg = {
    ...config,
    multimodal: {
      ...config.multimodal,
      imageGeneration: { provider: 'openai', baseUrl: base, model: 'gpt-image-smoke', apiKeyEnv: 'SMOKE_IMAGE_GEN_OPENAI_KEY' },
    },
  }
  check('OpenAI 图片 provider 视为已配置', isCapabilityConfigured(openaiCfg, 'imageGeneration') === true)
  let missingImageModelErr = ''
  try {
    await generateImage({ ...openaiCfg, multimodal: { ...openaiCfg.multimodal, imageGeneration: { ...openaiCfg.multimodal.imageGeneration, model: '' } } }, { prompt: '画一只猫' })
  } catch (err) { missingImageModelErr = err.message }
  check('图片生成缺少模型配置时明确报错', /未配置图片生成模型/.test(missingImageModelErr), missingImageModelErr)
  const genOa = await generateImage(openaiCfg, { prompt: '画一只猫', size: '1024x1024' })
  check('OpenAI 图片生成解析 b64_json', genOa.buffer.equals(genBytes) && genOa.mimeType === 'image/png' && genOa.model === 'gpt-image-smoke')
  const rOa = requests.find((r) => r.url === '/images/generations')
  check('OpenAI 图片生成请求参数正确', rOa && rOa.auth === 'Bearer sk-smoke-img-gen-openai' && rOa.body.model === 'gpt-image-smoke' && rOa.body.prompt === '画一只猫' && rOa.body.size === '1024x1024', JSON.stringify(rOa?.body))
  const genOaEdit = await generateImage(openaiCfg, { prompt: '改成蓝色', size: '1024x1024', imageBuffer: pngBytes, imageMime: 'image/png' })
  check('OpenAI 图生图走 /images/edits 并返回图片', genOaEdit.buffer.equals(genBytes) && requests.some((r) => r.url === '/images/edits'))

  const fallbackConfig = {
    ...config,
    multimodal: { ...config.multimodal, imageGeneration: {
      ...config.multimodal.imageGeneration,
      fallbacks: [{ provider: 'openai', baseUrl: base, model: 'gpt-image-fallback', apiKeyEnv: 'SMOKE_IMAGE_GEN_OPENAI_KEY' },
        { provider: 'openai', baseUrl: base, model: 'gpt-image-no-key', apiKeyEnv: 'SMOKE_NO_SUCH_KEY' }],
    } },
  }
  imageFailures.set('qwen-image-smoke', 1)
  const retried = await generateImage(fallbackConfig, { prompt: '重试后成功' })
  check('主通道失败一次后重试成功，不降级', retried.model === 'qwen-image-smoke' && retried.fallback === false && retried.attempts === 2)
  imageFailures.set('qwen-image-smoke', 2)
  const degraded = await generateImage(fallbackConfig, { prompt: '主通道失败后降级' })
  check('主通道重试仍失败后切换备用通道，跳过未配置备用项', degraded.model === 'gpt-image-fallback' && degraded.fallback === true && degraded.attempts === 3)
  imageFailures.set('qwen-image-smoke', 2)
  imageFailures.set('gpt-image-fallback', 1)
  let allFailed = ''
  try { await generateImage(fallbackConfig, { prompt: '全部失败' }) } catch (err) { allFailed = err.message }
  check('主通道和备用通道全部失败时抛错', /所有图片生成通道均失败/.test(allFailed) && imageFailures.get('gpt-image-fallback') === 0, allFailed)

  // ---- 对话入站附件说明 ----
  const fakeFiles = { get: (_userId, id) => (id === 'f-img' ? { path: picFile, name: 'cat.png', mime: 'image/png' } : null) }
  const svc = { config, files: fakeFiles }
  const notes = await ConversationService.prototype._describeAttachments.call(svc, 'u1', [
    { id: 'f-img', kind: 'image', fileName: 'cat.png', mime: 'image/png' },
  ], '这是什么动物')
  check('图片附件 → 自动理解并拼进模型说明（带文件ID）', /用户发来图片「cat\.png」（文件ID：f-img）/.test(notes) && /这是一只猫/.test(notes), notes)

  const missing = await ConversationService.prototype._describeAttachments.call(svc, 'u1', [
    { id: 'f-img', kind: 'video', fileName: 'a.mp4', mime: 'video/mp4' },
  ], '')
  check('视频附件在无法理解时给模型一句说明', /无法抽帧理解视频画面|暂未接入视频理解|未配置视频理解模型|视频理解失败/.test(missing), missing)

  const noCfg = await ConversationService.prototype._describeAttachments.call({ config: { multimodal: {} }, files: fakeFiles }, 'u1', [
    { id: 'f-img', kind: 'image', fileName: 'cat.png', mime: 'image/png' },
  ], '')
  check('未配置图片理解时给模型一句不可用说明', /未配置图片理解能力/.test(noCfg), noCfg)

  // 旧上传记录：kind=file、mime=application/octet-stream，按文件名兜底识别成语音并转写
  const legacyFiles = { get: (_u, id) => (id === 'f-voice' ? { path: voiceFile, name: '语音_1.m4a', mime: 'application/octet-stream' } : null) }
  const legacyNotes = await ConversationService.prototype._describeAttachments.call({ config, files: legacyFiles }, 'u1', [
    { id: 'f-voice', kind: 'file', fileName: '语音_1.m4a', mime: 'application/octet-stream' },
  ], '')
  check('旧附件记录：kind=file 但按文件名识别为语音并转写', /用户发来语音「语音_1\.m4a」/.test(legacyNotes) && /今天天气不错/.test(legacyNotes), legacyNotes)

  // ---- 多模态生成工具：AI 发图片 / 语音 / 视频 ----
  const files = new FileStore(path.join(tmpDir, 'data'))
  const devices = { list: () => [], call: async () => ({}) }
  const tools = new ToolRegistry({ devices, memory: {}, files, config })
  const schemaNames = tools.schemas().map((t) => t.name)
  check('工具注册表包含图片/视频/语音生成工具', ['image.generate', 'video.generate', 'speech.generate'].every((n) => schemaNames.includes(n)), schemaNames.join(','))
  check('工具提示含多模态生成工具', tools.hints('u1').some((t) => t.name === 'image.generate') && tools.hints('u1').some((t) => t.name === 'video.generate') && tools.hints('u1').some((t) => t.name === 'speech.generate'))
  check('工具提示文案稳定（不含在线设备数，避免 system prompt 随设备上下线变化）', !JSON.stringify(tools.hints('u1')).includes('台在线'))

  const media1 = []
  const imgTool = await tools.execute('image.generate', { prompt: '画一只柴犬' }, { userId: 'u1', role: 'owner', media: media1 })
  check('image.generate 返回文件与图片附件', imgTool.ok === true && imgTool.data.kind === 'image' && imgTool.data.mime === 'image/png'
    && media1.length === 1 && media1[0].mediaId === imgTool.data.fileId, JSON.stringify(imgTool.data))
  const imgFile = files.get('u1', imgTool.data.fileId)
  check('image.generate 文件已落盘（内容一致）', !!imgFile && fs.readFileSync(imgFile.path).equals(genBytes) && imgFile.mime === 'image/png', imgFile?.mime)
  const rGen = requests.filter((r) => r.url === '/api/v1/services/aigc/multimodal-generation/generation' && r.body.model === 'qwen-image-smoke')
  check('image.generate 请求符合 DashScope 协议', rGen.length >= 2 && rGen[rGen.length - 1].body.input?.messages?.[0]?.content?.[0]?.text === '画一只柴犬', JSON.stringify(rGen.at(-1)?.body).slice(0, 200))

  const fallbackTools = new ToolRegistry({ devices, memory: {}, files, config: fallbackConfig })
  imageFailures.set('qwen-image-smoke', 2)
  const fallbackMedia = []
  const fallbackToolResult = await fallbackTools.execute('image.generate', { prompt: '降级提示测试' }, { userId: 'u1', role: 'owner', media: fallbackMedia })
  check('image.generate 降级时 note 明确告知备用模型', fallbackToolResult.ok && fallbackToolResult.data.note.includes('主模型不可用，已降级到备用模型 gpt-image-fallback'))

  // 图生图：带参考图 imageId
  const refEntry = files.saveInbound('u1', { name: 'ref.png', buffer: pngBytes, mime: 'image/png' })
  const media2 = []
  const editTool = await tools.execute('image.generate', { prompt: '给它戴帽子', imageId: refEntry.id }, { userId: 'u1', role: 'owner', media: media2 })
  check('image.generate 支持参考图 imageId（图生图）', editTool.ok && editTool.data.mode === 'edit' && media2.length === 1)
  const rEdit = requests.filter((r) => r.url === '/api/v1/services/aigc/multimodal-generation/generation' && r.body.model === 'qwen-image-smoke').at(-1)
  check('图生图请求带 image data URI', String(rEdit?.body?.input?.messages?.[0]?.content?.[0]?.image || '').startsWith('data:image/png;base64,'), JSON.stringify(rEdit?.body).slice(0, 200))

  let ownerErr = ''
  try { await tools.execute('image.generate', { prompt: 'x' }, { userId: 'u1', role: 'user' }) } catch (err) { ownerErr = err.message }
  check('image.generate 仅 owner 可用', /仅 owner 可用/.test(ownerErr), ownerErr)

  const media3 = []
  const speechTool = await tools.execute('speech.generate', { text: '喵～你好呀' }, { userId: 'u1', role: 'user', media: media3 })
  check('speech.generate 返回音频附件并落盘', speechTool.ok && speechTool.data.kind === 'audio' && speechTool.data.mime === 'audio/wav'
    && media3.length === 1 && fs.readFileSync(files.get('u1', speechTool.data.fileId).path).equals(ttsBytes), JSON.stringify(speechTool.data))
  const ttsReq = requests.find((r) => r.url === '/api/v1/services/audio/tts/SpeechSynthesizer')
  check('speech.generate 请求符合 DashScope TTS 协议', ttsReq && ttsReq.auth === 'Bearer sk-smoke-speech'
    && ttsReq.body.model === 'qwen-tts-smoke' && ttsReq.body.input.text === '喵～你好呀' && ttsReq.body.input.voice === 'smoke-voice', JSON.stringify(ttsReq?.body))
  check('speech.generate 附件 kind=audio、文件名 .wav', media3[0].kind === 'audio' && /\.wav$/.test(media3[0].fileName), JSON.stringify(media3[0]))

  const media4 = []
  const videoTool = await tools.execute('video.generate', { prompt: '一只猫在草地上散步', duration: 2, resolution: '480P' }, { userId: 'u1', role: 'user', media: media4 })
  check('video.generate 返回视频附件并落盘', videoTool.ok && videoTool.data.kind === 'video' && videoTool.data.mime === 'video/mp4'
    && media4.length === 1 && fs.readFileSync(files.get('u1', videoTool.data.fileId).path).equals(videoBytes), JSON.stringify(videoTool.data))
  const videoReq = requests.find((r) => r.url === '/api/v1/services/aigc/video-generation/video-synthesis')
  check('video.generate 异步任务请求符合 DashScope 协议', videoReq && videoReq.headers['x-dashscope-async'] === 'enable'
    && videoReq.body.model === 'wan-smoke' && videoReq.body.input?.prompt === '一只猫在草地上散步'
    && videoReq.body.parameters?.duration === 2 && videoReq.body.parameters?.resolution === '480P', JSON.stringify(videoReq?.body).slice(0, 200))
  check('video.generate 任务轮询后返回 taskId', videoTool.data.taskId === 'task-smoke-1' && media4[0].kind === 'video' && videoPolls >= 2, JSON.stringify(videoTool.data))

  // 未配置能力时给明确错误（临时清掉外部环境里的 POLARIS_* Key，避免被当成已配置）
  const savedEnvKeys = {}
  for (const k of ['POLARIS_SPEECH_KEY', 'POLARIS_IMAGE_GEN_KEY', 'POLARIS_VIDEO_GEN_KEY']) { savedEnvKeys[k] = process.env[k]; delete process.env[k] }
  const bareTools = new ToolRegistry({ devices, memory: {}, files, config: { multimodal: {}, speech: {} } })
  const errs = []
  for (const [name, args] of [['image.generate', { prompt: 'x' }], ['video.generate', { prompt: 'x' }], ['speech.generate', { text: 'x' }]]) {
    try { await bareTools.execute(name, args, { userId: 'u1', role: 'owner' }) } catch (err) { errs.push(err.message) }
  }
  for (const [k, v] of Object.entries(savedEnvKeys)) { if (v !== undefined) process.env[k] = v }
  check('未配置能力时工具抛明确错误', /未配置图片生成能力/.test(errs[0] || '') && /未配置视频生成能力/.test(errs[1] || '') && /未配置语音生成能力/.test(errs[2] || ''), JSON.stringify(errs))
} finally {
  server.close()
  try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
}

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1

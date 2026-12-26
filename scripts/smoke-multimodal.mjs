/**
 * 多模态能力（D1）冒烟（秒级，不启动服务；用本地假服务）：
 *   - 配置判定：按 apiKeyEnv 读 Key，未配置返回 false
 *   - 图片理解：OpenAI 兼容 chat/completions（model / image_url data URI / 文本 prompt / 鉴权头）
 *   - 语音转写：multimodal-generation（input_audio data URI / format 参数）
 *   - 图片生成：multimodal-generation（返回图片地址 → 下载）
 *   - 对话入站附件：_describeAttachments 把图片理解 / 语音转写拼成给模型的说明；未配置时给不可用说明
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

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

const pngBytes = Buffer.from('fake-png-image-bytes')
const genBytes = Buffer.from('fake-generated-png')
const requests = []
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    let json = {}
    try { json = JSON.parse(body || '{}') } catch {}
    requests.push({ url: req.url, auth: req.headers.authorization || '', body: json })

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
    if (req.method === 'POST' && req.url === '/api/v1/services/aigc/multimodal-generation/generation') {
      if (json.input?.messages?.[0]?.content?.[0]?.type === 'input_audio') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ output: { text: '今天天气不错' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ output: { choices: [{ message: { content: [{ image: `http://127.0.0.1:${port}/gen.png` }] } }] } }))
      return
    }
    if (req.method === 'GET' && req.url === '/gen.png') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(genBytes)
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

const config = {
  multimodal: {
    imageUnderstanding: { provider: 'aliyun', baseUrl: base, model: 'qwen-vl-smoke', apiKeyEnv: 'SMOKE_IMG_UNDERSTAND_KEY' },
    speechUnderstanding: { provider: 'aliyun', baseUrl: base, model: 'qwen-asr-smoke', apiKeyEnv: 'SMOKE_SPEECH_UNDERSTAND_KEY' },
    imageGeneration: { provider: 'aliyun', baseUrl: base, model: 'qwen-image-smoke', apiKeyEnv: 'SMOKE_IMAGE_GEN_KEY' },
  },
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-mm-'))
const picFile = path.join(tmpDir, 'cat.png')
fs.writeFileSync(picFile, pngBytes)

try {
  // ---- 配置判定 ----
  check('已配置图片理解（Key 来自环境变量）', isCapabilityConfigured(config, 'imageUnderstanding') === true)
  check('未配置 Key 视为未配置', isCapabilityConfigured(config, 'videoUnderstanding') === false)
  check('环境变量为空视为未配置', isCapabilityConfigured({ multimodal: { imageUnderstanding: { ...config.multimodal.imageUnderstanding, apiKeyEnv: 'SMOKE_NO_SUCH_KEY' } } }, 'imageUnderstanding') === false)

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
  check('图片生成返回图片 Buffer', gen.buffer.equals(genBytes) && gen.mimeType === 'image/png' && gen.model === 'qwen-image-smoke')
  const r3 = requests.find((r) => r.url === '/api/v1/services/aigc/multimodal-generation/generation' && r.body.model === 'qwen-image-smoke')
  check('图片生成请求符合 DashScope 协议', r3 && r3.body.input?.messages?.[0]?.content?.[0]?.text === '画一只猫')

  // ---- 对话入站附件说明 ----
  const fakeFiles = { get: (_userId, id) => (id === 'f-img' ? { path: picFile, name: 'cat.png', mime: 'image/png' } : null) }
  const svc = { config, files: fakeFiles }
  const notes = await ConversationService.prototype._describeAttachments.call(svc, 'u1', [
    { id: 'f-img', kind: 'image', fileName: 'cat.png', mime: 'image/png' },
  ], '这是什么动物')
  check('图片附件 → 自动理解并拼进模型说明', /用户发来图片「cat\.png」/.test(notes) && /这是一只猫/.test(notes), notes)

  const missing = await ConversationService.prototype._describeAttachments.call(svc, 'u1', [
    { id: 'f-img', kind: 'video', fileName: 'a.mp4', mime: 'video/mp4' },
  ], '')
  check('视频附件第一版不处理（没有说明）', missing === '')

  const noCfg = await ConversationService.prototype._describeAttachments.call({ config: { multimodal: {} }, files: fakeFiles }, 'u1', [
    { id: 'f-img', kind: 'image', fileName: 'cat.png', mime: 'image/png' },
  ], '')
  check('未配置图片理解时给模型一句不可用说明', /未配置图片理解能力/.test(noCfg), noCfg)
} finally {
  server.close()
  try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
}

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1

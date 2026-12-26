/**
 * 语音回复（TTS）冒烟（秒级，不启动服务；TTS 用本地假服务）：
 *   - splitVoiceText：<voice> 标记拆分（含变体 / 未闭合 / 代码块字面量 / 是否隐藏口语段）
 *   - textForSpeech：去 Markdown / 括号动作描写 / 超长截断
 *   - synthesizeSpeech：请求 DashScope 协议（模型/音色/文案/鉴权头）、data 与 url 两种音频返回、未配置与错误提示
 */
import http from 'node:http'
import { splitVoiceText, textForSpeech, synthesizeSpeech, isSpeechConfigured } from '../service/core/speech.mjs'

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

// ---- 文本拆分 ----
const a = splitVoiceText('<voice>喵～测试</voice>正文说明', { hideVoice: true })
check('hideVoice：口语段只进 voiceText，正文只剩标签外内容', a.text === '正文说明' && a.voiceText === '喵～测试', JSON.stringify(a))
const b = splitVoiceText('<voice>喵～测试</voice>正文说明', { hideVoice: false })
check('不隐藏：口语段文本保留在正文（只去标记）', b.text === '喵～测试正文说明' && b.voiceText === '喵～测试', JSON.stringify(b))
const c = splitVoiceText('[voice]变体写法[/voice]正文', { hideVoice: true })
check('方括号变体标记同样识别', c.text === '正文' && c.voiceText === '变体写法', JSON.stringify(c))
const d = splitVoiceText('开头<voice>没闭合也收进语音', { hideVoice: true })
check('未闭合语音段收到文末', d.text === '开头' && d.voiceText === '没闭合也收进语音', JSON.stringify(d))
const e = splitVoiceText('写法是 `<voice>口语</voice>` 这样', { hideVoice: true })
check('行内代码里的标记是字面量不处理', e.text === '写法是 `<voice>口语</voice>` 这样' && e.voiceText === '', JSON.stringify(e))
const f = splitVoiceText('普通回复没有语音标记', { hideVoice: true })
check('无标记时原文返回', f.text === '普通回复没有语音标记' && f.voiceText === '')

// ---- 朗读文本清洗 ----
const cleaned = textForSpeech('**好的**（爪子拍了拍）[文档](https://example.com/a) https://x.test `code`')
check('朗读文本去掉 Markdown/链接/括号动作', cleaned === '好的文档 code', cleaned)
const long = textForSpeech('喵'.repeat(1500))
check('超长截断到 1024 字以内', long.length === 1024 && long.endsWith('…'), String(long.length))

// ---- TTS 协议 ----
const wavA = Buffer.from('RIFF-fake-wav-data-A')
const wavB = Buffer.from('RIFF-fake-wav-data-B')
const requests = []
const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/v1/services/audio/tts/SpeechSynthesizer') {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const json = JSON.parse(body || '{}')
      requests.push({ auth: req.headers.authorization || '', body: json })
      if (json.input?.text === '走地址返回') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ output: { audio: { url: `http://127.0.0.1:${port}/audio-b.wav` } } }))
        return
      }
      if (json.input?.text === '触发错误') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 'InvalidParameter', message: 'bad voice' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ output: { audio: { data: `data:audio/wav;base64,${wavA.toString('base64')}` } } }))
    })
    return
  }
  if (req.method === 'GET' && req.url === '/audio-b.wav') {
    res.writeHead(200, { 'content-type': 'audio/wav' })
    res.end(wavB)
    return
  }
  res.writeHead(404).end()
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

try {
  process.env.SMOKE_SPEECH_KEY = 'sk-smoke-speech'
  const config = {
    speech: {
      provider: 'aliyun',
      baseUrl: `http://127.0.0.1:${port}`,
      model: 'qwen-tts-test',
      voice: 'test-voice',
      format: 'wav',
      sampleRate: 16000,
      apiKeyEnv: 'SMOKE_SPEECH_KEY',
    },
  }
  check('已配置语音合成（apiKey 来自环境变量）', isSpeechConfigured(config) === true)
  check('未配置 Key 视为未配置', isSpeechConfigured({ speech: { ...config.speech, apiKeyEnv: 'SMOKE_NO_SUCH_KEY' } }) === false)

  const speech = await synthesizeSpeech(config, '<voice>喵～</voice>', {})
  check('TTS 返回音频与 mime', speech.buffer.equals(wavA) && speech.mimeType === 'audio/wav' && speech.format === 'wav' && speech.model === 'qwen-tts-test')
  check('请求体与鉴权头符合 DashScope 协议', requests[0].auth === 'Bearer sk-smoke-speech' && requests[0].body.model === 'qwen-tts-test' && requests[0].body.input.voice === 'test-voice' && requests[0].body.input.format === 'wav' && requests[0].body.input.sample_rate === 16000, JSON.stringify(requests[0]))

  const viaUrl = await synthesizeSpeech(config, '走地址返回', {})
  check('audio.url 返回时下载音频', viaUrl.buffer.equals(wavB))

  let errMsg = ''
  try { await synthesizeSpeech(config, '触发错误', {}) } catch (err) { errMsg = err.message }
  check('TTS 接口报错抛明确错误', /语音合成失败/.test(errMsg) && /bad voice/.test(errMsg), errMsg)

  let noKeyMsg = ''
  try { await synthesizeSpeech({ speech: { ...config.speech, apiKeyEnv: 'SMOKE_NO_SUCH_KEY' } }, '你好') } catch (err) { noKeyMsg = err.message }
  check('未配置 Key 时抛错', /未配置语音合成 API Key/.test(noKeyMsg), noKeyMsg)

  let emptyMsg = ''
  try { await synthesizeSpeech(config, '（全是动作描写）') } catch (err) { emptyMsg = err.message }
  check('没有可朗读文本时抛错', /没有可朗读的文本/.test(emptyMsg), emptyMsg)
} finally {
  server.close()
}

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1

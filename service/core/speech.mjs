/**
 * 语音回复（TTS）：把回复里 <voice>…</voice> 圈出的口语段合成为音频
 *
 * 配置：config.speech（provider / baseUrl / model / voice / format / sampleRate / apiKeyEnv）
 * API Key 只从环境变量读取（apiKeyEnv，默认 POLARIS_SPEECH_KEY），不写入配置文件。
 * 合成协议：阿里云百炼 DashScope SpeechSynthesizer（POST /api/v1/services/audio/tts/SpeechSynthesizer）。
 */

// voice 标记：模型偶尔写成 [voice]、全角括号等变体，按「voice 控制标记」统一识别各种常见括号写法
const VOICE_MARKER_RE = /<\s*\/?\s*voice\s*>|＜\s*\/?\s*voice\s*＞|\[\s*\/?\s*voice\s*\]|［\s*\/?\s*voice\s*］|【\s*\/?\s*voice\s*】|〔\s*\/?\s*voice\s*〕/gi
// 代码块 / 行内代码里的 <voice> 是字面示例，不当作控制标记处理
const CODE_SPAN_RE = /```[\s\S]*?```|`[^`\n]*`/g

function findVoiceMarkers(raw) {
  const codeRanges = []
  CODE_SPAN_RE.lastIndex = 0
  let cm
  while ((cm = CODE_SPAN_RE.exec(raw))) codeRanges.push([cm.index, cm.index + cm[0].length])
  const inCode = (i) => codeRanges.some(([a, b]) => i >= a && i < b)
  const markers = []
  VOICE_MARKER_RE.lastIndex = 0
  let m
  while ((m = VOICE_MARKER_RE.exec(raw))) {
    if (!inCode(m.index)) {
      markers.push({ start: m.index, end: m.index + m[0].length, isClose: m[0].includes('/') })
    }
  }
  return markers
}

/**
 * 拆分语音段：text 为去掉 voice 标记后的正文，voiceText 为各语音段拼接（无语音段时为空）。
 * 只有开标记没有闭标记时，语音段收到文末；孤立的闭标记只从正文去掉、不产生语音段。
 * hideVoice=true 时（语音回复已开启），语音段内容只进 voiceText，不再重复留在正文里。
 */
export function splitVoiceText(text, { hideVoice = false } = {}) {
  const raw = typeof text === 'string' ? text : ''
  const markers = findVoiceMarkers(raw)
  const parts = []
  let visible = ''
  let cursor = 0
  let segContentStart = -1
  for (const mk of markers) {
    if (segContentStart === -1) {
      visible += raw.slice(cursor, mk.start)
      cursor = mk.end
      if (!mk.isClose) segContentStart = mk.end
    } else {
      const seg = raw.slice(segContentStart, mk.start).trim()
      if (seg) parts.push(seg)
      if (!hideVoice) visible += raw.slice(cursor, mk.start)
      cursor = mk.end
      segContentStart = -1
    }
  }
  if (segContentStart === -1) {
    visible += raw.slice(cursor)
  } else {
    const seg = raw.slice(segContentStart).trim()
    if (seg) parts.push(seg)
    if (!hideVoice) visible += raw.slice(cursor)
  }
  return {
    text: visible.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(),
    voiceText: parts.join('\n').trim(),
  }
}

const SPEECH_MAX_CHARS = 1024

/** 去掉 Markdown/链接/代码块等不适合朗读的东西，截断到 TTS 上限。 */
export function textForSpeech(raw) {
  let t = String(raw || '')
  t = t.replace(/```[\s\S]*?```/g, '（代码略）')
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  t = t.replace(/https?:\/\/\S+/g, '')
  // 括号里的动作/神态描写（如「（爪子拍了拍）」）不朗读；含嵌套括号时逐层剥掉
  let prev = ''
  while (prev !== t) {
    prev = t
    t = t.replace(/[（(][^（(）)]*[）)]/g, '')
  }
  t = t.replace(/[*_`#>~]+/g, '')
  t = t.replace(/\s+/g, ' ').trim()
  if (t.length > SPEECH_MAX_CHARS) t = t.slice(0, SPEECH_MAX_CHARS - 1) + '…'
  return t
}

function speechSettings(config) {
  const sp = config?.speech || {}
  const provider = String(sp.provider || 'aliyun')
  const apiKey = process.env[sp.apiKeyEnv || 'POLARIS_SPEECH_KEY'] || ''
  return {
    provider,
    baseUrl: String(sp.baseUrl || 'https://dashscope.aliyuncs.com').replace(/\/+$/, ''),
    model: String(sp.model || 'qwen-audio-3.1-tts-plus'),
    voice: String(sp.voice || 'longanlingxin_v3.1'),
    format: String(sp.format || 'wav'),
    sampleRate: Number(sp.sampleRate) || 24000,
    timeoutMs: Number(sp.timeoutMs) || 120000,
    apiKey,
  }
}

export function isSpeechConfigured(config) {
  const sp = speechSettings(config)
  return sp.provider === 'aliyun' && !!sp.apiKey && !!sp.baseUrl
}

/**
 * 文字转语音（阻塞网络调用）：返回 { buffer, mimeType, format, model }
 * 失败抛错，由调用方降级为只发文字。
 */
export async function synthesizeSpeech(config, text, { voice, model, rate, pitch, volume, instruction } = {}) {
  const input = textForSpeech(text)
  if (!input) throw new Error('没有可朗读的文本')
  const sp = speechSettings(config)
  if (sp.provider !== 'aliyun') throw new Error(`不支持的语音合成 provider：${sp.provider}`)
  if (!sp.apiKey) throw new Error('未配置语音合成 API Key（speech.apiKeyEnv 指向的环境变量为空）')
  if (!sp.baseUrl) throw new Error('未配置语音合成 baseUrl')
  const payload = {
    text: input,
    voice: voice || sp.voice,
    format: sp.format,
    sample_rate: sp.sampleRate,
  }
  if (Number.isFinite(Number(rate))) payload.rate = Number(rate)
  if (Number.isFinite(Number(pitch))) payload.pitch = Number(pitch)
  if (Number.isFinite(Number(volume))) payload.volume = Number(volume)
  if (instruction) payload.instruction = String(instruction)
  const body = { model: model || sp.model, input: payload }
  const res = await fetch(`${sp.baseUrl}/api/v1/services/audio/tts/SpeechSynthesizer`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${sp.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(sp.timeoutMs),
  })
  const raw = await res.text()
  let data = null
  try { data = JSON.parse(raw) } catch {}
  if (!res.ok || data?.error || (data?.code && !data?.output)) {
    const msg = data?.error?.message || data?.message || data?.code || raw.slice(0, 200)
    throw new Error(`语音合成失败：HTTP ${res.status} ${msg}`)
  }
  const audio = data?.output?.audio || {}
  let buffer
  if (audio.url) {
    const dl = await fetch(audio.url, { signal: AbortSignal.timeout(sp.timeoutMs) })
    if (!dl.ok) throw new Error(`语音合成下载失败：HTTP ${dl.status}`)
    buffer = Buffer.from(await dl.arrayBuffer())
  } else if (audio.data) {
    buffer = Buffer.from(String(audio.data).replace(/^data:audio\/\w+;base64,/, ''), 'base64')
  } else {
    throw new Error('语音合成未返回音频')
  }
  return {
    buffer,
    mimeType: sp.format === 'mp3' ? 'audio/mpeg' : 'audio/wav',
    format: sp.format,
    model: body.model,
  }
}

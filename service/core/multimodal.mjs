/**
 * 多模态能力（D1）：图片理解 / 语音理解 / 语音生成 / 图片生成 / 视频生成
 *
 * 配置：config.multimodal.<capability>（provider / baseUrl / model / voice / apiKeyEnv）
 * API Key 只从 apiKeyEnv 指向的环境变量读取（/opt/polaris/.env），不写进配置文件。
 * 协议：阿里云百炼 DashScope
 *   - 图片理解：OpenAI 兼容 /compatible-mode/v1/chat/completions（图片走 data URI）
 *   - 语音理解：/api/v1/services/aigc/multimodal-generation/generation（input_audio data URI）
 *   - 图片生成：/api/v1/services/aigc/multimodal-generation/generation
 *   - 视频生成：/api/v1/services/aigc/video-generation/video-synthesis（异步任务 + 轮询）
 * 语音回复（TTS）的配置与实现在 speech.mjs（config.speech）。
 */

export const MULTIMODAL_CAPABILITIES = [
  'imageUnderstanding',
  'videoUnderstanding',
  'speechUnderstanding',
  'imageGeneration',
  'videoGeneration',
  'speechGeneration',
]

export const CAPABILITY_LABELS = {
  imageUnderstanding: '图片理解',
  videoUnderstanding: '视频理解',
  speechUnderstanding: '语音理解',
  imageGeneration: '图片生成',
  videoGeneration: '视频生成',
  speechGeneration: '语音生成',
}

const PATHS = {
  chat: '/compatible-mode/v1/chat/completions',
  multimodal: '/api/v1/services/aigc/multimodal-generation/generation',
  videoSynthesis: '/api/v1/services/aigc/video-generation/video-synthesis',
  tasks: '/api/v1/tasks',
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function capabilitySettings(config, capability) {
  const raw = config?.multimodal?.[capability] || {}
  const apiKeyEnv = String(raw.apiKeyEnv || '')
  return {
    provider: String(raw.provider || 'aliyun'),
    baseUrl: String(raw.baseUrl || '').replace(/\/+$/, ''),
    model: String(raw.model || ''),
    voice: String(raw.voice || ''),
    timeoutMs: Number(raw.timeoutMs) || 0,
    apiKey: apiKeyEnv ? (process.env[apiKeyEnv] || '') : '',
    apiKeyEnv,
  }
}

function configuredImageFallbacks(config) {
  const providers = providersFor('imageGeneration')
  return (Array.isArray(config?.multimodal?.imageGeneration?.fallbacks) ? config.multimodal.imageGeneration.fallbacks : [])
    .map((raw) => {
      const apiKeyEnv = String(raw?.apiKeyEnv || '')
      return {
        provider: String(raw?.provider || 'aliyun'),
        baseUrl: String(raw?.baseUrl || '').replace(/\/+$/, ''),
        model: String(raw?.model || ''),
        timeoutMs: Number(raw?.timeoutMs) || 0,
        apiKeyEnv,
        apiKey: apiKeyEnv ? (process.env[apiKeyEnv] || '') : '',
      }
    })
    .filter((s) => providers.includes(s.provider) && s.baseUrl && s.model && s.apiKey)
}

/** 各能力支持的 provider（新增 provider 时在这里登记并在对应能力里实现适配）。 */
const CAPABILITY_PROVIDERS = {
  imageUnderstanding: ['aliyun'],
  videoUnderstanding: ['aliyun'],
  speechUnderstanding: ['aliyun'],
  imageGeneration: ['aliyun', 'openai'],
  videoGeneration: ['aliyun'],
  speechGeneration: ['aliyun'],
}

function providersFor(capability) {
  return CAPABILITY_PROVIDERS[capability] || ['aliyun']
}

/** 该能力是否已配置（provider 受支持、有 baseUrl 且 apiKeyEnv 环境变量有值）。 */
export function isCapabilityConfigured(config, capability) {
  const s = capabilitySettings(config, capability)
  // Fallbacks are optional: an absent/unusable fallback key must not disable a valid primary.
  return providersFor(capability).includes(s.provider) && !!s.apiKey && !!s.baseUrl
}

function requireSettings(config, capability) {
  const s = capabilitySettings(config, capability)
  const label = CAPABILITY_LABELS[capability] || capability
  if (!providersFor(capability).includes(s.provider)) throw new Error(`不支持的${label} provider：${s.provider}`)
  if (!s.baseUrl) throw new Error(`未配置「${label}」baseUrl（config.multimodal.${capability}）`)
  if (!s.apiKey) throw new Error(`未配置「${label}」API Key（config.multimodal.${capability}.apiKeyEnv 指向的环境变量为空）`)
  return s
}

async function fetchJson(url, { method = 'POST', apiKey, headers = {}, body, timeoutMs = 120000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const raw = await res.text()
  let data = null
  try { data = JSON.parse(raw) } catch {}
  if (!res.ok || data?.error || (data?.code && !data?.output)) {
    const msg = data?.error?.message || data?.message || data?.code || raw.slice(0, 200)
    throw new Error(`HTTP ${res.status}：${msg}`)
  }
  return data ?? {}
}

async function downloadBuffer(url, timeoutMs = 180000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}

function joinContentText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('')
  }
  return String(content || '')
}

// ── 图片理解 ──────────────────────────────────────────────────────────────────

/** 图片理解：传入图片 Buffer + 可选问题，返回 { text, model, usage }。 */
export async function understandImage(config, {
  buffer,
  mime = 'image/png',
  prompt = '请描述这张图片的内容。',
  model,
  maxTokens = 1024,
  temperature = 0.2,
  timeoutMs,
} = {}) {
  const s = requireSettings(config, 'imageUnderstanding')
  if (!buffer || !buffer.length) throw new Error('图片为空')
  const dataUri = `data:${mime || 'image/png'};base64,${buffer.toString('base64')}`
  const data = await fetchJson(s.baseUrl + PATHS.chat, {
    apiKey: s.apiKey,
    body: {
      model: model || s.model || 'qwen3.8-omni-flash',
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: dataUri } },
          { type: 'text', text: String(prompt || '请描述这张图片的内容。') },
        ],
      }],
      max_tokens: maxTokens,
      temperature,
    },
    timeoutMs: timeoutMs || s.timeoutMs || 120000,
  })
  const text = joinContentText(data?.choices?.[0]?.message?.content).trim()
  if (!text) throw new Error('图片理解返回内容为空')
  return { text, model: data?.model || model || s.model, usage: data?.usage || null }
}

/** 多图理解（视频抽帧等）：一次请求塞多张图 + 一个问题，返回 { text, model }。 */
export async function understandImages(config, {
  images = [],
  prompt = '请描述这些图片的内容。',
  capability = 'videoUnderstanding',
  model,
  maxTokens = 1200,
  temperature = 0.2,
  timeoutMs,
} = {}) {
  const s = requireSettings(config, capability)
  if (!Array.isArray(images) || !images.length) throw new Error('没有图片')
  const content = images.map((img) => ({
    type: 'image_url',
    image_url: { url: `data:${img.mime || 'image/jpeg'};base64,${img.buffer.toString('base64')}` },
  }))
  content.push({ type: 'text', text: String(prompt) })
  const data = await fetchJson(s.baseUrl + PATHS.chat, {
    apiKey: s.apiKey,
    body: {
      model: model || s.model || 'qwen3.8-omni-flash',
      messages: [{ role: 'user', content }],
      max_tokens: maxTokens,
      temperature,
    },
    timeoutMs: timeoutMs || s.timeoutMs || 120000,
  })
  const text = joinContentText(data?.choices?.[0]?.message?.content).trim()
  if (!text) throw new Error('图片理解返回内容为空')
  return { text, model: data?.model || model || s.model, usage: data?.usage || null }
}

// ── 语音理解（识别 / 转写） ────────────────────────────────────────────────────

function audioFormatOf(fileName, mime) {
  const ext = String(fileName || '').split('.').pop().toLowerCase()
  if (ext === 'wav') return 'wav'
  if (ext === 'mp3') return 'mp3'
  const m = String(mime || '').toLowerCase()
  if (m.includes('wav')) return 'wav'
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3'
  if (m.includes('mp4') || m.includes('m4a')) return 'm4a'
  if (m.includes('webm')) return 'webm'
  if (m.includes('ogg')) return 'ogg'
  if (m.includes('amr')) return 'amr'
  return ext || 'mp3'
}

/** 语音理解：音频 Buffer → 转写文本。返回 { text, model }。 */
export async function transcribeAudio(config, {
  buffer,
  fileName = 'voice.m4a',
  mime = 'audio/mp4',
  model,
  timeoutMs,
} = {}) {
  const s = requireSettings(config, 'speechUnderstanding')
  if (!buffer || !buffer.length) throw new Error('音频为空')
  const format = audioFormatOf(fileName, mime)
  const dataUri = `data:audio/${format};base64,${buffer.toString('base64')}`
  const data = await fetchJson(s.baseUrl + PATHS.multimodal, {
    apiKey: s.apiKey,
    headers: { 'X-DashScope-SSE': 'disable' },
    body: {
      model: model || s.model || 'qwen-audio-3.0-asr-flash',
      input: { messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: dataUri } }] }] },
      parameters: { format },
    },
    timeoutMs: timeoutMs || s.timeoutMs || 120000,
  })
  const text = data?.output?.text
    ?? data?.text
    ?? data?.output?.sentence?.text
    ?? data?.sentence?.text
    ?? ''
  return { text: String(text || '').trim(), model: model || s.model }
}

// ── 图片生成 / 编辑 ──────────────────────────────────────────────────────────

function normalizeSize(size) {
  const s = String(size || '').trim().replace(/[xX×]/, '*')
  if (!s) return ''
  if (!/^\d{2,5}\*\d{2,5}$/.test(s)) throw new Error('size 格式应为 宽x高（如 1024x1024）')
  return s
}

/** 图片生成 / 编辑：主通道失败重试一次，再依次尝试已配置的备用通道。 */
export async function generateImage(config, opts = {}) {
  const primary = requireSettings(config, 'imageGeneration')
  if (!opts.prompt) throw new Error('prompt 不能为空')
  if (!opts.model && !primary.model) throw new Error('未配置图片生成模型（config.multimodal.imageGeneration.model）')
  const channels = [primary, ...configuredImageFallbacks(config)]
  const errors = []
  let attempts = 0
  for (let channelIndex = 0; channelIndex < channels.length; channelIndex += 1) {
    const channel = channels[channelIndex]
    const retries = channelIndex === 0 ? 1 : 0
    for (let retry = 0; retry <= retries; retry += 1) {
      attempts += 1
      try {
        const result = channel.provider === 'openai'
          ? await generateOpenAiImage(channel, opts)
          : await generateDashScopeImage(channel, opts)
        return { ...result, model: result.model || opts.model || channel.model, fallback: channelIndex > 0, attempts }
      } catch (err) {
        errors.push(`${channel.model || channel.provider}: ${err.message || err}`)
      }
    }
  }
  throw new Error(`所有图片生成通道均失败（${attempts} 次尝试）：${errors.join('；')}`)
}

/** DashScope 协议图片生成 / 编辑（文生图或带参考图编辑）。 */
async function generateDashScopeImage(s, {
  prompt,
  size,
  model,
  imageBuffer,
  imageMime = 'image/png',
  timeoutMs,
} = {}) {
  const content = []
  if (imageBuffer && imageBuffer.length) {
    content.push({ image: `data:${imageMime};base64,${imageBuffer.toString('base64')}` })
  }
  content.push({ text: String(prompt) })
  const parameters = {}
  const normSize = normalizeSize(size)
  if (normSize) parameters.size = normSize
  const finalModel = model || s.model
  const data = await fetchJson(s.baseUrl + PATHS.multimodal, {
    apiKey: s.apiKey,
    body: {
      model: finalModel,
      input: { messages: [{ role: 'user', content }] },
      parameters,
    },
    timeoutMs: timeoutMs || s.timeoutMs || 300000,
  })
  const parts = data?.output?.choices?.[0]?.message?.content || []
  const imagePart = Array.isArray(parts) ? parts.find((p) => p?.image || p?.image_url?.url) : null
  const url = imagePart?.image || imagePart?.image_url?.url || ''
  if (!url) throw new Error('图片生成未返回图片地址')
  const buffer = await downloadBuffer(url)
  return { buffer, mimeType: 'image/png', model: finalModel, usage: data?.usage || null }
}

/**
 * OpenAI 兼容 Images API 图片生成 / 编辑（如 gpt-image 系列中转站）：
 *   - 文生图：POST {baseUrl}/images/generations（JSON: model / prompt / size）
 *   - 图生图：POST {baseUrl}/images/edits（multipart: model / prompt / size / image）
 * 响应兼容 data[0].b64_json 与 data[0].url 两种返回。
 */
async function generateOpenAiImage(s, {
  prompt,
  size,
  model,
  imageBuffer,
  imageMime = 'image/png',
  timeoutMs,
} = {}) {
  const finalModel = model || s.model
  const normSize = normalizeSize(size)
  const sizeParam = normSize ? normSize.replace('*', 'x') : ''
  const timeout = timeoutMs || s.timeoutMs || 300000
  let data = null
  if (imageBuffer && imageBuffer.length) {
    const form = new FormData()
    form.append('model', finalModel)
    form.append('prompt', String(prompt))
    if (sizeParam) form.append('size', sizeParam)
    const ext = /jpe?g/i.test(imageMime) ? 'jpg' : /webp/i.test(imageMime) ? 'webp' : 'png'
    form.append('image', new Blob([imageBuffer], { type: imageMime || 'image/png' }), `image.${ext}`)
    const res = await fetch(`${s.baseUrl}/images/edits`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(timeout),
    })
    const raw = await res.text()
    try { data = JSON.parse(raw) } catch {}
    if (!res.ok || data?.error) {
      const msg = data?.error?.message || data?.message || raw.slice(0, 200)
      throw new Error(`HTTP ${res.status}：${msg}`)
    }
  } else {
    const body = { model: finalModel, prompt: String(prompt) }
    if (sizeParam) body.size = sizeParam
    data = await fetchJson(`${s.baseUrl}/images/generations`, { apiKey: s.apiKey, body, timeoutMs: timeout })
  }
  const item = Array.isArray(data?.data) ? data.data[0] : null
  if (!item) throw new Error('图片生成未返回图片数据')
  let buffer
  if (item.b64_json) buffer = Buffer.from(item.b64_json, 'base64')
  else if (item.url) buffer = await downloadBuffer(item.url)
  else throw new Error('图片生成未返回图片地址')
  return { buffer, mimeType: item.mime_type || 'image/png', model: data?.model || finalModel, usage: data?.usage || null }
}

// ── 视频生成（异步任务 + 轮询） ────────────────────────────────────────────────

export async function generateVideo(config, {
  prompt,
  model,
  duration,
  resolution,
  ratio,
  audio,
  seed,
  imageUrl,
  pollIntervalMs = 5000,
  timeoutMs = 900000,
  onStatus,
} = {}) {
  const s = requireSettings(config, 'videoGeneration')
  const text = String(prompt || '').trim()
  if (!text && !imageUrl) throw new Error('prompt 和 imageUrl 至少提供一个')
  const input = {}
  if (text) input.prompt = text
  if (imageUrl) input.media = [{ type: 'first_frame', url: String(imageUrl) }]
  const parameters = {
    resolution: resolution || '720P',
    ratio: ratio || 'adaptive',
    duration: duration ?? 5,
    audio: audio !== false,
    prompt_extend: true,
    watermark: false,
  }
  if (seed !== undefined && seed !== null) parameters.seed = seed
  const finalModel = model || s.model || 'wan3.0-video'
  const created = await fetchJson(s.baseUrl + PATHS.videoSynthesis, {
    apiKey: s.apiKey,
    headers: { 'X-DashScope-Async': 'enable' },
    body: { model: finalModel, input, parameters },
    timeoutMs: 120000,
  })
  const taskId = created?.output?.task_id
  if (!taskId) throw new Error('视频生成任务创建失败：未返回 task_id')
  const deadline = Date.now() + timeoutMs
  let lastStatus = ''
  while (Date.now() < deadline) {
    await sleep(pollIntervalMs)
    const info = await fetchJson(`${s.baseUrl}${PATHS.tasks}/${taskId}`, {
      method: 'GET',
      apiKey: s.apiKey,
      timeoutMs: 60000,
    })
    const out = info?.output || {}
    const status = String(out.task_status || '').toUpperCase()
    if (status && status !== lastStatus) {
      lastStatus = status
      if (typeof onStatus === 'function') { try { onStatus(status) } catch {} }
    }
    if (status === 'SUCCEEDED') {
      const url = out.video_url || out.videoUrl
      if (!url) throw new Error('视频生成完成但未返回 video_url')
      const buffer = await downloadBuffer(url, 300000)
      return { buffer, mimeType: 'video/mp4', model: finalModel, taskId, duration: out.duration ?? parameters.duration }
    }
    if (['FAILED', 'CANCELED', 'CANCELLED', 'UNKNOWN'].includes(status)) {
      throw new Error(`视频生成失败：${out.message || out.code || status}`)
    }
  }
  throw new Error(`视频生成超时（task_id=${taskId}）`)
}

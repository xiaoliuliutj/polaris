/**
 * Polaris 配置加载与校验（P0 契约 §6）
 *
 * 优先级：环境变量 POLARIS_CONFIG（文件路径）> 配置文件 > 内置默认值。
 * 密钥不写在主配置里：apiKey 只允许从环境变量读取；文件版密钥留给后续 credentials.json。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ERROR_CODES, makeError } from './errors.mjs'

export const CONFIG_VERSION = 1

export const DEFAULT_CONFIG = Object.freeze({
  version: CONFIG_VERSION,
  instance: { name: 'polaris' },
  server: {
    host: '127.0.0.1',
    port: 17780,
    controlHost: '127.0.0.1',
    controlPort: 17781,
    publicUrl: '',
    trustProxy: false,
  },
  paths: {
    dataDir: 'data',
    releasesDir: 'releases',
    logsDir: 'logs',
  },
  auth: {
    sessionTtlDays: 30,
    pairingTtlMinutes: 5,
    maxLoginAttempts: 5,
  },
  agent: {
    engine: 'sdk',
    turnTimeoutMs: 600000,
    modelTimeoutMs: 120000,
    maxToolCalls: 100,
    maxHistoryMessages: 80,
    maxContextChars: 120000,
    // 上下文占用超过该百分比后，回合结束自动压缩（换新 SDK 会话 + 交接摘要）；0 = 关闭
    autoCompactPercent: 50,
    requireApprovalTools: ['exec.run'],
    approvalTimeoutMs: 300000,
    // 主会话常驻会话（streaming-input 保活；空闲 TTL 回收；配置/系统提示/工具变化时重建）
    warmSession: { enabled: false, idleMs: 300000 },
  },
  model: {
    provider: 'mock',
    baseUrl: '',
    model: 'mock-echo',
    apiKeyEnv: 'POLARIS_MODEL_KEY',
    maxTokens: 2048,
    // 全局模型的上下文窗口上限（对齐 Jarvis 设定：1M；用户模型自己的 contextWindow 优先）
    contextWindow: 1000000,
    temperature: 0.7,
    timeoutMs: 120000,
    fallbackModels: [],
    stream: true,
  },
  // 语音回复（TTS）：App 设置开启「语音回复」后把 <voice> 口语段合成为音频；API Key 只从 apiKeyEnv 环境变量读
  speech: {
    provider: 'aliyun',
    baseUrl: 'https://dashscope.aliyuncs.com',
    model: 'qwen-audio-3.1-tts-plus',
    voice: 'longanlingxin_v3.1',
    format: 'wav',
    sampleRate: 24000,
    apiKeyEnv: 'POLARIS_SPEECH_KEY',
    timeoutMs: 120000,
  },
  // 多模态能力（D1）：图片理解 / 语音理解 / 语音生成 / 图片生成 / 视频生成。
  // provider / baseUrl / model 写这里，API Key 只从 apiKeyEnv 指向的环境变量读（/opt/polaris/.env）
  multimodal: {
    imageUnderstanding: { provider: 'aliyun', baseUrl: '', model: 'qwen3.8-omni-flash', apiKeyEnv: 'POLARIS_IMAGE_UNDERSTAND_KEY' },
    videoUnderstanding: { provider: 'aliyun', baseUrl: '', model: 'qwen3.8-omni-flash', apiKeyEnv: 'POLARIS_VIDEO_UNDERSTAND_KEY' },
    speechUnderstanding: { provider: 'aliyun', baseUrl: '', model: 'qwen-audio-3.0-asr-flash', apiKeyEnv: 'POLARIS_SPEECH_UNDERSTAND_KEY' },
    imageGeneration: { provider: 'aliyun', baseUrl: '', model: 'qwen-image-3.0', apiKeyEnv: 'POLARIS_IMAGE_GEN_KEY' },
    videoGeneration: { provider: 'aliyun', baseUrl: '', model: 'wan3.0-video', apiKeyEnv: 'POLARIS_VIDEO_GEN_KEY' },
    speechGeneration: { provider: 'aliyun', baseUrl: '', model: 'qwen-audio-3.1-tts-plus', voice: '', apiKeyEnv: 'POLARIS_SPEECH_KEY' },
  },
  // 子代理（方向五）：代码修改类任务交给外部 OpenAI 兼容模型执行；没额度/不可用时主模型退化为自己做。
  // baseUrl / model 写这里，API Key 只从 apiKeyEnv 指向的环境变量读（/opt/polaris/.env）
  subagent: {
    enabled: true,
    // 执行体：codex = 按任务拉起 Codex CLI（默认）；api = 自研 OpenAI 兼容工具循环
    executor: 'codex',
    codexBin: 'codex',
    baseUrl: '',
    model: '',
    apiKeyEnv: 'SUBAGENT_API_KEY',
    maxConcurrent: 2,
    timeoutMs: 1800000,
    maxToolCalls: 60,
    // 完成后自动验收（调同款 OpenAI 兼容模型审 diff）；验收通过自动合并回目标仓库；完成后发通知
    autoReview: true,
    autoMerge: true,
    notify: true,
    // 多子代理扩展接口：{ profileName: { executor, codexBin, model, baseUrl, apiKeyEnv, ... } }
    profiles: {},
    // 常驻线程空闲超过 N 分钟自动刷新（下次任务重新开线程）；0/负数 → 120
    threadIdleMinutes: 120,
    // 每天凌晨几点后清理一次已结束任务的 worktree（分支保留）
    cleanupHour: 4,
  },
  scheduler: {
    tickMs: 30000,
    timezone: 'Asia/Shanghai',
    lateWindowMinutes: 120,
  },
  delivery: {
    queueMax: 1000,
    offlineTtlHours: 72,
  },
  storage: {
    dir: 'data/artifacts',
    maxUploadMb: 50,
  },
  deploy: {
    source: 'git',
    channel: 'stable',
    repo: 'https://github.com/xiaoliuliutj/polaris.git',
    keepReleases: 3,
    drainTimeoutMs: 60000,
    healthTimeoutMs: 30000,
  },
  selfUpdate: {
    // 可写源码工作区（相对项目根或绝对路径）；留空=自动（仓库根/项目根/src）
    workspace: '',
  },
  localExec: {
    // 天枢本地优先执行：能本地执行的 fs.*/exec.run 在服务端工作区跑，显式 device 才上设备
    enabled: true,
    // 本地工作区（相对项目根或绝对路径）；留空=selfUpdate 工作区
    workspace: '',
  },
  compat: {
    minSupportedProtocol: 1,
  },
  limits: {
    maxActiveRuns: 3,
    maxActiveTasksPerDevice: 2,
    execTimeoutMs: 1800000,
    outputMaxBytes: 1048576,
    maxReadBytes: 262144,
    maxListEntries: 500,
  },
  security: {
    requireTls: false,
    rateLimitPerMinute: 120,
  },
  logging: {
    level: 'info',
    rotateMb: 20,
    keepFiles: 10,
  },
})

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return structuredClone(base)
  const out = isPlainObject(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(patch)) {
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMerge(out[key], value)
    else out[key] = value
  }
  return out
}

export function loadConfig(root, env = process.env) {
  const file = env.POLARIS_CONFIG
    ? path.resolve(env.POLARIS_CONFIG)
    : path.join(root, 'polaris.config.json')

  let raw = {}
  if (fs.existsSync(file)) {
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (err) {
      throw makeError(ERROR_CODES.DEPLOY_CONFIG_INVALID, `配置文件解析失败：${path.basename(file)}`, {
        details: { path: file, reason: err.message },
      })
    }
  }

  const config = deepMerge(DEFAULT_CONFIG, raw)
  const errors = validateConfig(config)
  if (errors.length) {
    throw makeError(ERROR_CODES.DEPLOY_CONFIG_INVALID, '配置校验失败', { details: { errors } })
  }

  // 部署后 release 目录会变，但配置与数据必须留在稳定根目录。
  // 因此以配置文件所在目录为根，而不是以代码 release 目录为根。
  const baseRoot = env.POLARIS_CONFIG ? path.dirname(file) : root
  config._file = file
  config._root = baseRoot
  config._dataDir = path.resolve(baseRoot, config.paths.dataDir)
  config._releasesDir = path.resolve(baseRoot, config.paths.releasesDir)
  config._logsDir = path.resolve(baseRoot, config.paths.logsDir)
  return config
}

function intInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max
}

function isValidTimezoneName(tz) {
  const name = String(tz || '').trim()
  if (!name) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name }).format(new Date())
    return true
  } catch {
    return false
  }
}

export function validateConfig(config) {
  const errors = []

  if (!intInRange(config.server.port, 1, 65535)) errors.push('server.port 必须是 1~65535 的整数')
  if (!intInRange(config.server.controlPort, 1, 65535)) errors.push('server.controlPort 必须是 1~65535 的整数')
  if (!['mock', 'anthropic', 'openai'].includes(config.model.provider)) {
    errors.push('model.provider 必须是 mock | anthropic | openai')
  }
  if (config.model.provider !== 'mock' && !config.model.model) {
    errors.push('非 mock 模式必须填写 model.model')
  }
  if (config.model.provider !== 'mock' && !config.model.baseUrl) {
    errors.push('非 mock 模式必须填写 model.baseUrl')
  }
  if (!['sdk', 'custom'].includes(config.agent.engine)) errors.push('agent.engine 必须是 sdk | custom')
  if (!intInRange(config.agent.maxToolCalls, 1, 1000)) errors.push('agent.maxToolCalls 必须是 1~1000')
  if (!intInRange(config.agent.turnTimeoutMs, 1000, 3600000)) errors.push('agent.turnTimeoutMs 必须是 1s~1h')
  if (typeof config.model.stream !== 'boolean') errors.push('model.stream 必须是布尔值')
  if (!isValidTimezoneName(config.scheduler?.timezone)) {
    errors.push('scheduler.timezone 必须是合法的 IANA 时区名（如 Asia/Shanghai）')
  }
  if (!['git', 'artifact'].includes(config.deploy.source)) errors.push('deploy.source 必须是 git | artifact')
  if (!['stable', 'latest'].includes(config.deploy.channel)) errors.push('deploy.channel 必须是 stable | latest')
  if (config.deploy.repo !== undefined && typeof config.deploy.repo !== 'string') errors.push('deploy.repo 必须是字符串')
  if (!intInRange(config.deploy.keepReleases, 1, 100)) errors.push('deploy.keepReleases 必须是 1~100')
  if (!intInRange(config.compat.minSupportedProtocol, 1, 999)) errors.push('compat.minSupportedProtocol 必须是正整数')
  if (!intInRange(config.limits.maxActiveRuns, 1, 100)) errors.push('limits.maxActiveRuns 必须是 1~100')
  if (!intInRange(config.limits.execTimeoutMs, 1000, 24 * 3600000)) errors.push('limits.execTimeoutMs 超出范围')
  if (!intInRange(config.limits.outputMaxBytes, 1024, 100 * 1024 * 1024)) errors.push('limits.outputMaxBytes 超出范围')
  if (typeof config.localExec?.enabled !== 'boolean') errors.push('localExec.enabled 必须是布尔值')
  if (config.localExec?.workspace !== undefined && typeof config.localExec.workspace !== 'string') {
    errors.push('localExec.workspace 必须是字符串')
  }

  return errors
}

/** 解析模型 API Key：运行时注入的 apiKey（用户模型配置）优先，否则从环境变量读，避免密钥进主配置。 */
export function resolveModelKey(config, env = process.env) {
  if (config.model.provider === 'mock') return null
  if (config.model.apiKey) return String(config.model.apiKey)
  const key = env[config.model.apiKeyEnv || 'POLARIS_MODEL_KEY'] || ''
  return key || null
}

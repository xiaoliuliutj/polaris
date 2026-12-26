/**
 * 用户模型与能力配置（对齐 Jarvis App「设置 → 模型与能力」）
 *
 * 持久化（每用户）：
 *   data/users/<uid>/app/models.json         模型元数据（不含密钥）
 *   data/users/<uid>/app/model-secrets.json  加密后的 API Key / 原始 LLM 配置（AES-256-GCM）
 * 主密钥：data/secrets/master.key（首次自动生成，0600 权限）
 *
 * capability：chat | image | video | voice | embedding
 * 对话模型（chat）两种配置方式：
 *   rawConfig —— Claude Code settings 风格整段 JSON（兼容 env.ANTHROPIC_* / model），加密保存不拆字段
 *   分字段    —— provider / baseUrl / model / apiKey / authMode
 * 对话运行时取「启用、优先级最高、带可用 Key」的 chat 模型；没有时由调用方决定是否回退全局配置。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { appDir, ensureUserDirs } from './paths.mjs'
import { readJson, writeJson, ensureDir } from './json-store.mjs'
import { newId } from '../../packages/shared/ids.mjs'

export const MODEL_CAPABILITIES = ['chat', 'image', 'video', 'voice', 'embedding']

function nowIso() {
  return new Date().toISOString()
}

function modelsFile(dataDir, userId) {
  return path.join(appDir(dataDir, userId), 'models.json')
}

function secretsFile(dataDir, userId) {
  return path.join(appDir(dataDir, userId), 'model-secrets.json')
}

function masterKeyFile(dataDir) {
  return path.join(dataDir, 'secrets', 'master.key')
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function normalizeContextWindow(value) {
  if (value === undefined || value === null || value === '') return 0
  const n = Math.round(Number(value))
  return Number.isFinite(n) && n > 0 ? n : 0
}

function firstValue(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim() !== '') return String(value).trim()
  }
  return ''
}

/**
 * 统一 provider 名称（anthropic / openai / mock）：
 * 显式名称原样返回；自定义或未知名称按 baseUrl 的协议特征归类（含 anthropic 走 Anthropic 协议，其余按 OpenAI 兼容）。
 */
export function normalizeProvider(provider, baseUrl = '') {
  const p = String(provider || '').trim().toLowerCase()
  if (p === 'anthropic' || p === 'openai' || p === 'mock') return p
  return /anthropic/i.test(String(baseUrl || '')) ? 'anthropic' : 'openai'
}

/**
 * Claude Code settings 风格整段配置 → 运行时字段
 * 兼容：顶层字段 / config / credentials / auth / authentication 子对象 / env.ANTHROPIC_*、OPENAI_*
 */
export function extractRawModelConfig(raw) {
  const parsed = isPlainObject(raw) ? raw : {}
  const env = isPlainObject(parsed.env) ? parsed.env : {}
  const sources = [parsed, parsed.config, parsed.credentials, parsed.auth, parsed.authentication]
    .filter(isPlainObject)
  const pick = (...keys) => {
    for (const source of sources) {
      for (const key of keys) {
        const value = source[key]
        if (value !== undefined && value !== null && String(value).trim() !== '') return String(value).trim()
      }
    }
    return ''
  }
  const apiKey = firstValue(
    pick('apiKey', 'api_key', 'key', 'token', 'authToken', 'accessToken'),
    env.ANTHROPIC_API_KEY,
    env.ANTHROPIC_AUTH_TOKEN,
    env.OPENAI_API_KEY,
    env.API_KEY,
    env.TOKEN,
  )
  const baseUrl = firstValue(
    pick('baseUrl', 'base_url', 'baseURL', 'endpoint', 'url'),
    env.ANTHROPIC_BASE_URL,
    env.OPENAI_BASE_URL,
    env.BASE_URL,
    env.API_BASE_URL,
  )
  const model = firstValue(pick('model', 'model_name', 'modelName'), env.ANTHROPIC_MODEL)
  const envHasAnthropic = !!(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN)
  const providerRaw = firstValue(pick('provider', 'type'), envHasAnthropic ? 'anthropic' : (env.OPENAI_API_KEY ? 'openai' : 'anthropic'))
  const inferredAuthMode = (env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_API_KEY)
    ? 'auth_token'
    : ((env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN) ? 'api_key' : 'both')
  const authMode = firstValue(pick('authMode', 'auth_mode'), inferredAuthMode)
  return {
    provider: normalizeProvider(providerRaw, baseUrl),
    baseUrl,
    model,
    apiKey,
    authMode,
  }
}

export class ModelStore {
  constructor(dataDir) {
    this.dataDir = dataDir
    this._key = null
  }

  _masterKey() {
    if (this._key) return this._key
    const file = masterKeyFile(this.dataDir)
    try {
      if (fs.existsSync(file)) {
        const hex = fs.readFileSync(file, 'utf8').trim()
        if (/^[a-f0-9]{64}$/i.test(hex)) {
          this._key = Buffer.from(hex, 'hex')
          return this._key
        }
      }
    } catch {}
    const key = crypto.randomBytes(32)
    ensureDir(path.dirname(file))
    fs.writeFileSync(file, key.toString('hex') + '\n', { encoding: 'utf8', mode: 0o600 })
    this._key = key
    return key
  }

  _encrypt(value) {
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', this._masterKey(), iv)
    const data = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()])
    return {
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    }
  }

  _decrypt(payload) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', this._masterKey(), Buffer.from(payload.iv, 'base64'))
      decipher.setAuthTag(Buffer.from(payload.tag, 'base64'))
      return Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]).toString('utf8')
    } catch {
      return null
    }
  }

  _readSecrets(userId) {
    const data = readJson(secretsFile(this.dataDir, userId), { version: 1, secrets: {} })
    return { version: 1, secrets: isPlainObject(data?.secrets) ? data.secrets : {} }
  }

  _writeSecrets(userId, data) {
    ensureUserDirs(this.dataDir, userId)
    writeJson(secretsFile(this.dataDir, userId), data)
  }

  _setSecret(userId, name, value) {
    const data = this._readSecrets(userId)
    data.secrets[name] = this._encrypt(value)
    this._writeSecrets(userId, data)
  }

  _getSecret(userId, name) {
    const payload = this._readSecrets(userId).secrets[name]
    if (!payload) return null
    return this._decrypt(payload)
  }

  _hasSecret(userId, name) {
    return !!this._readSecrets(userId).secrets[name]
  }

  _deleteSecret(userId, name) {
    const data = this._readSecrets(userId)
    if (!data.secrets[name]) return false
    delete data.secrets[name]
    this._writeSecrets(userId, data)
    return true
  }

  _readModels(userId) {
    const data = readJson(modelsFile(this.dataDir, userId), { version: 1, models: [] })
    return { version: 1, models: Array.isArray(data?.models) ? data.models : [] }
  }

  _writeModels(userId, models) {
    ensureUserDirs(this.dataDir, userId)
    writeJson(modelsFile(this.dataDir, userId), { version: 1, models })
  }

  _public(userId, model) {
    const hasRaw = !!model.raw && this._hasSecret(userId, `model:${model.id}:raw`)
    return {
      ...model,
      hasKey: hasRaw || this._hasSecret(userId, `model:${model.id}:apiKey`),
    }
  }

  list(userId) {
    return this._readModels(userId).models
      .slice()
      .sort((a, b) => (b.priority || 0) - (a.priority || 0))
      .map((model) => this._public(userId, model))
  }

  get(userId, id) {
    const model = this._readModels(userId).models.find((m) => m.id === id)
    return model ? this._public(userId, model) : null
  }

  /** 读取原始 LLM 配置（含 Key，只在服务端运行时使用） */
  getRawConfig(userId, id) {
    const text = this._getSecret(userId, `model:${id}:raw`)
    if (!text) return null
    try {
      const parsed = JSON.parse(text)
      return isPlainObject(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  upsert(userId, input = {}) {
    const capability = MODEL_CAPABILITIES.includes(input.capability) ? input.capability : 'chat'
    const data = this._readModels(userId)
    const id = String(input.id || newId('model'))
    const existingIndex = data.models.findIndex((m) => m.id === id)
    const existing = existingIndex >= 0 ? data.models[existingIndex] : {}

    // 原样整段保存的对话 LLM 配置：只保留展示元数据，密钥加密存 secrets
    if (capability === 'chat' && input.rawConfig !== undefined) {
      let raw = input.rawConfig
      if (typeof raw === 'string') {
        try { raw = JSON.parse(raw) } catch { throw new Error('rawConfig JSON 格式错误') }
      }
      if (!isPlainObject(raw)) throw new Error('rawConfig 必须是 JSON 对象')
      const entry = {
        id,
        capability: 'chat',
        name: String(input.name || raw.name || raw.model || existing.name || 'LLM 配置').slice(0, 80),
        raw: true,
        enabled: input.enabled !== undefined ? !!input.enabled : (existing.enabled !== false),
        priority: Number.isFinite(Number(input.priority)) ? Number(input.priority) : (existing.priority || 0),
        contextWindow: input.contextWindow === undefined
          ? (existing.contextWindow || 0)
          : normalizeContextWindow(input.contextWindow),
        createdAt: existing.createdAt || nowIso(),
        updatedAt: nowIso(),
      }
      this._setSecret(userId, `model:${id}:raw`, JSON.stringify(raw))
      this._deleteSecret(userId, `model:${id}:apiKey`)
      data.models = existingIndex >= 0
        ? data.models.map((m, i) => (i === existingIndex ? entry : m))
        : [...data.models, entry]
      this._writeModels(userId, data.models)
      return this._public(userId, entry)
    }

    // 原始配置只改元数据（编辑时配置留空 = 保持原配置）
    if (existing.raw) {
      const entry = {
        ...existing,
        name: String(input.name || existing.name || 'LLM 配置').slice(0, 80),
        enabled: input.enabled !== undefined ? !!input.enabled : (existing.enabled !== false),
        priority: Number.isFinite(Number(input.priority)) ? Number(input.priority) : (existing.priority || 0),
        contextWindow: input.contextWindow === undefined
          ? (existing.contextWindow || 0)
          : normalizeContextWindow(input.contextWindow),
        updatedAt: nowIso(),
      }
      data.models = data.models.map((m, i) => (i === existingIndex ? entry : m))
      this._writeModels(userId, data.models)
      return this._public(userId, entry)
    }

    const entry = {
      id,
      capability,
      name: String(input.name || existing.name || input.model || '未命名模型').slice(0, 80),
      provider: String(input.provider || existing.provider || (capability === 'chat' ? 'anthropic' : 'custom')),
      baseUrl: String(input.baseUrl ?? existing.baseUrl ?? '').trim(),
      model: String(input.model ?? existing.model ?? '').trim(),
      authMode: String(input.authMode || existing.authMode || 'both'),
      params: isPlainObject(input.params) ? input.params : (existing.params || {}),
      raw: false,
      enabled: input.enabled !== undefined ? !!input.enabled : (existing.enabled !== false),
      priority: Number.isFinite(Number(input.priority)) ? Number(input.priority) : (existing.priority || 0),
      contextWindow: input.contextWindow === undefined
        ? (existing.contextWindow || 0)
        : normalizeContextWindow(input.contextWindow),
      createdAt: existing.createdAt || nowIso(),
      updatedAt: nowIso(),
    }
    if (input.apiKey) this._setSecret(userId, `model:${id}:apiKey`, String(input.apiKey))
    data.models = existingIndex >= 0
      ? data.models.map((m, i) => (i === existingIndex ? entry : m))
      : [...data.models, entry]
    this._writeModels(userId, data.models)
    return this._public(userId, entry)
  }

  remove(userId, id) {
    const data = this._readModels(userId)
    const next = data.models.filter((m) => m.id !== id)
    if (next.length === data.models.length) return false
    this._writeModels(userId, next)
    this._deleteSecret(userId, `model:${id}:apiKey`)
    this._deleteSecret(userId, `model:${id}:raw`)
    return true
  }

  /** 该用户当前可用的对话模型运行时（启用、优先级最高、带 Key）；没有返回 null */
  resolveChat(userId) {
    const models = this._readModels(userId).models
      .filter((m) => m.capability === 'chat' && m.enabled !== false)
      .sort((a, b) => (b.priority || 0) - (a.priority || 0))
    for (const model of models) {
      if (model.raw) {
        const raw = this.getRawConfig(userId, model.id)
        if (!raw) continue
        const fields = extractRawModelConfig(raw)
        if (!fields.apiKey) continue
        return { id: model.id, name: model.name, raw: true, contextWindow: Number(model.contextWindow) || 0, ...fields }
      }
      const apiKey = this._getSecret(userId, `model:${model.id}:apiKey`)
      if (!apiKey) continue
      return {
        id: model.id,
        name: model.name,
        raw: false,
        provider: normalizeProvider(model.provider, model.baseUrl),
        baseUrl: model.baseUrl || '',
        model: model.model || '',
        apiKey,
        authMode: model.authMode || 'both',
        contextWindow: Number(model.contextWindow) || 0,
      }
    }
    return null
  }

  /** 测试连接：GET <baseUrl>/v1/models；返回 { ok, status?, error?, detail? }（不抛异常） */
  async testConnection(userId, id) {
    const model = this._readModels(userId).models.find((m) => m.id === id)
    if (!model) return { ok: false, error: '模型不存在' }
    let apiKey = ''
    let baseUrl = ''
    let provider = 'anthropic'
    let authMode = 'both'
    if (model.raw) {
      const raw = this.getRawConfig(userId, id)
      if (!raw) return { ok: false, error: '原始配置不存在' }
      const fields = extractRawModelConfig(raw)
      apiKey = fields.apiKey
      baseUrl = fields.baseUrl
      provider = fields.provider
      authMode = fields.authMode
    } else {
      apiKey = this._getSecret(userId, `model:${id}:apiKey`) || ''
      baseUrl = model.baseUrl || ''
      provider = normalizeProvider(model.provider, baseUrl)
      authMode = model.authMode || 'both'
    }
    if (!apiKey) return { ok: false, error: '还没有配置 API Key' }
    const base = String(baseUrl || '').replace(/\/+$/, '')
    if (!base) return { ok: false, error: '缺少 baseUrl' }
    const url = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`
    const headers = authMode === 'auth_token'
      ? { authorization: `Bearer ${apiKey}` }
      : authMode === 'api_key'
        ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
        : provider === 'anthropic'
          ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', authorization: `Bearer ${apiKey}` }
          : { authorization: `Bearer ${apiKey}` }
    try {
      const resp = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(8000) })
      if (resp.ok) return { ok: true, status: resp.status, message: '连接成功' }
      const body = await resp.text().catch(() => '')
      return { ok: false, status: resp.status, error: `连接失败（HTTP ${resp.status}）`, detail: body.slice(0, 200) }
    } catch (err) {
      return { ok: false, error: `连接失败：${err.message}` }
    }
  }
}

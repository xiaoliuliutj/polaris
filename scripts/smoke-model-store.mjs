/**
 * 用户模型与能力冒烟（秒级，不启动服务、不请求网络）：
 *   - ModelStore：CRUD / 密钥加密落盘 / 原始配置解析 / resolveChat 优先级
 *   - ConversationService 运行时解析：用户模型优先、owner 回退全局、普通用户无模型报错、SDK 引擎按 provider 自适应
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ModelStore, extractRawModelConfig, normalizeProvider } from '../service/core/model-store.mjs'
import { ConversationService } from '../service/core/conversation.mjs'

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

function makeConfig(overrides = {}) {
  return {
    agent: { engine: 'custom', maxToolCalls: 10, maxHistoryMessages: 20, maxContextChars: 20000, turnTimeoutMs: 5000, requireApprovalTools: [] },
    model: { provider: 'mock', baseUrl: '', model: 'mock-echo', apiKeyEnv: 'POLARIS_MODEL_KEY', stream: false },
    ...overrides,
  }
}

function makeConversation(config, modelStore) {
  const roles = { owner1: 'owner', member1: 'user' }
  const model = {
    id: 'mock',
    async complete() { return { text: 'mock 回复', toolCalls: [], usage: { input: 1, output: 1 } } },
    async stream() { return this.complete() },
  }
  return new ConversationService({
    config,
    root: process.cwd(),
    dataDir: tmp,
    sessions: {},
    memory: {},
    model,
    modelStore,
    tools: {},
    devices: {},
    getUserRole: (userId) => roles[userId] || 'user',
  })
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-models-'))
try {
  check('provider 归一：自定义按 baseUrl 协议归类', normalizeProvider('custom', 'https://api.anthropic.com') === 'anthropic' && normalizeProvider('custom', 'https://example.com/v1') === 'openai' && normalizeProvider('openai', '') === 'openai')
  const extracted = extractRawModelConfig({ env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_AUTH_TOKEN: 'sk-raw-1', ANTHROPIC_MODEL: 'claude-x' } })
  check('原始配置解析：env.ANTHROPIC_*', extracted.provider === 'anthropic' && extracted.apiKey === 'sk-raw-1' && extracted.baseUrl === 'https://api.anthropic.com' && extracted.model === 'claude-x' && extracted.authMode === 'auth_token', JSON.stringify(extracted))
  const extracted2 = extractRawModelConfig({ config: { api_key: 'sk-2', base_url: 'https://example.com/v1', model: 'm2', provider: 'openai' } })
  check('原始配置解析：嵌套 config 字段', extracted2.provider === 'openai' && extracted2.apiKey === 'sk-2' && extracted2.model === 'm2', JSON.stringify(extracted2))

  const store = new ModelStore(tmp)
  const rawModel = store.upsert('owner1', {
    capability: 'chat',
    name: '原始配置',
    rawConfig: { env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_AUTH_TOKEN: 'sk-raw-secret' }, model: 'claude-x' },
    contextWindow: 250000,
  })
  check('创建原始配置模型：不回传密钥且 hasKey', rawModel.raw === true && rawModel.hasKey === true && !JSON.stringify(rawModel).includes('sk-raw-secret') && rawModel.contextWindow === 250000, JSON.stringify(rawModel))
  const modelsJson = fs.readFileSync(path.join(tmp, 'users', 'owner1', 'app', 'models.json'), 'utf8')
  const secretsJson = fs.readFileSync(path.join(tmp, 'users', 'owner1', 'app', 'model-secrets.json'), 'utf8')
  check('密钥加密落盘（明文不出现在文件里）', !modelsJson.includes('sk-raw-secret') && !secretsJson.includes('sk-raw-secret') && secretsJson.includes('"iv"'))

  const runtimeRaw = store.resolveChat('owner1')
  check('resolveChat 解析原始配置', runtimeRaw?.provider === 'anthropic' && runtimeRaw?.apiKey === 'sk-raw-secret' && runtimeRaw?.model === 'claude-x' && runtimeRaw?.raw === true, JSON.stringify(runtimeRaw))

  // 优先级：高优先级的分字段模型胜出
  const lowModel = store.upsert('owner1', { capability: 'chat', name: '低优先', provider: 'openai', baseUrl: 'https://example.com/v1', model: 'gpt-low', apiKey: 'sk-low' })
  store.upsert('user2', { capability: 'chat', name: '低优先', provider: 'openai', baseUrl: 'https://example.com/v1', model: 'gpt-low', apiKey: 'sk-low2', priority: 1 })
  store.upsert('user2', { capability: 'chat', name: '高优先', provider: 'openai', baseUrl: 'https://example.com/v1', model: 'gpt-high', apiKey: 'sk-high', priority: 5 })
  check('高优先级模型优先', store.resolveChat('user2')?.model === 'gpt-high')
  check('无 Key 模型跳过', (() => {
    store.upsert('user3', { capability: 'chat', name: '无 Key', provider: 'openai', baseUrl: 'https://example.com/v1', model: 'nokey' })
    return store.resolveChat('user3') === null
  })())
  check('非对话能力不参与对话运行时', (() => {
    store.upsert('user4', { capability: 'image', name: '生图', provider: 'openai', model: 'img', apiKey: 'sk-img' })
    return store.resolveChat('user4') === null && store.list('user4')[0].capability === 'image'
  })())
  const edited = store.upsert('owner1', { id: lowModel.id, capability: 'chat', name: '改名后', enabled: true, contextWindow: 150000 })
  check('只改元数据保留原 Key', edited.name === '改名后' && edited.hasKey === true && edited.contextWindow === 150000 && store.resolveChat('owner1')?.apiKey === 'sk-raw-secret', JSON.stringify(edited))
  const removed = store.remove('owner1', lowModel.id)
  check('删除模型并清理密钥', removed === true && store.list('owner1').every((m) => m.id !== lowModel.id) && !store._hasSecret('owner1', `model:${lowModel.id}:apiKey`))
  let badRaw = false
  try { store.upsert('owner1', { capability: 'chat', rawConfig: 'not-json' }) } catch { badRaw = true }
  check('非法 rawConfig 报错', badRaw)

  // ---- ConversationService 运行时解析 ----
  const store2 = new ModelStore(path.join(tmp, 'runtime'))
  const convCustom = makeConversation(makeConfig(), store2)
  // owner 无用户模型 → 回退全局 mock
  const ownerRuntime = convCustom._resolveChatRuntime('owner1')
  check('owner 无用户模型回退全局模型', ownerRuntime.engine === 'custom' && ownerRuntime.client.id === 'mock')
  // 普通用户无模型 → 报错客户端
  const memberRuntime = convCustom._resolveChatRuntime('member1')
  let memberErr = ''
  try { await memberRuntime.client.complete({ system: '', messages: [] }) } catch (err) { memberErr = err.message }
  check('普通用户无模型明确报错', /模型与能力/.test(memberErr), memberErr)
  // 普通用户配置了 openai 模型 → 使用该模型客户端
  store2.upsert('member1', { capability: 'chat', provider: 'openai', baseUrl: 'https://example.com/v1', model: 'gpt-m', apiKey: 'sk-m' })
  const memberWithModel = convCustom._resolveChatRuntime('member1')
  check('普通用户使用自己的模型', memberWithModel.engine === 'custom' && memberWithModel.client.id === 'openai' && memberWithModel.config.model.model === 'gpt-m')
  // 普通用户只有无 Key 配置 → 提示补 Key
  store2.upsert('member2', { capability: 'chat', provider: 'openai', baseUrl: 'https://example.com/v1', model: 'gpt-m' })
  let nokeyErr = ''
  try { await convCustom._resolveChatRuntime('member2').client.complete({ system: '', messages: [] }) } catch (err) { nokeyErr = err.message }
  check('有配置无 Key 提示补 Key', /API Key/.test(nokeyErr), nokeyErr)

  // SDK 引擎：anthropic 全局 → owner 走 SDK；用户 openai 模型 → 该用户回落自定义引擎
  const sdkConfig = makeConfig({
    agent: { engine: 'sdk', maxToolCalls: 10, maxHistoryMessages: 20, maxContextChars: 20000, turnTimeoutMs: 5000, requireApprovalTools: [] },
    model: { provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-global', apiKeyEnv: 'POLARIS_MODEL_KEY', apiKey: 'sk-global', stream: true },
  })
  const convSdk = makeConversation(sdkConfig, store2)
  const sdkOwner = convSdk._resolveChatRuntime('owner1')
  check('SDK 引擎：owner 回退全局 anthropic 走 SDK', sdkOwner.engine === 'sdk' && sdkOwner.config.model.model === 'claude-global')
  const sdkMember = convSdk._resolveChatRuntime('member1')
  check('SDK 引擎：用户 openai 模型走自定义引擎', sdkMember.engine === 'custom' && sdkMember.client.id === 'openai')
  store2.upsert('member3', { capability: 'chat', rawConfig: { env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }, apiKey: 'sk-member-raw', model: 'claude-m' } })
  const sdkMemberRaw = convSdk._resolveChatRuntime('member3')
  check('SDK 引擎：用户 anthropic 原始配置走 SDK 且用用户 Key', sdkMemberRaw.engine === 'sdk' && sdkMemberRaw.config.model.apiKey === 'sk-member-raw' && sdkMemberRaw.config.model.model === 'claude-m')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1

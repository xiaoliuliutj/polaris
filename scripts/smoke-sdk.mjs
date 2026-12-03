/**
 * Claude Code SDK 真实链路冒烟。
 *
 * 需要 Anthropic 兼容环境（不打印密钥）：
 *   POLARIS_MODEL_KEY 或 ANTHROPIC_AUTH_TOKEN
 *   ANTHROPIC_BASE_URL
 *   ANTHROPIC_MODEL
 *
 * 没有 Key 时跳过（退出 0）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const KEY = process.env.POLARIS_MODEL_KEY || process.env.ANTHROPIC_AUTH_TOKEN || ''
const BASE_URL = process.env.ANTHROPIC_BASE_URL || ''
const MODEL = process.env.ANTHROPIC_MODEL || ''
if (!KEY || !BASE_URL || !MODEL) {
  console.log('⏭ 没有可用的 Anthropic 兼容环境，跳过 SDK 冒烟')
  process.exit(0)
}

const PORT = 17887
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-sdk-'))
const configFile = path.join(tmp, 'polaris.config.json')
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'polaris.config.json'), 'utf8'))
config.server.port = PORT
config.agent.engine = 'sdk'
config.model = {
  ...config.model,
  provider: 'anthropic',
  baseUrl: BASE_URL,
  model: MODEL,
  apiKeyEnv: 'POLARIS_MODEL_KEY',
}
config.paths.dataDir = path.join(tmp, 'data')
config.paths.logsDir = path.join(tmp, 'logs')
config.paths.releasesDir = path.join(tmp, 'releases')
fs.writeFileSync(configFile, JSON.stringify(config, null, 2))

const child = spawn(process.execPath, [path.join(ROOT, 'service', 'index.mjs')], {
  cwd: ROOT,
  env: { ...process.env, POLARIS_CONFIG: configFile, POLARIS_MODEL_KEY: KEY },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
})
let logs = ''
child.stdout.on('data', (d) => { logs += d })
child.stderr.on('data', (d) => { logs += d })

const workspace = path.join(tmp, 'workspace')
fs.mkdirSync(workspace, { recursive: true })
const tianji = spawn(process.execPath, [path.join(ROOT, 'packages', 'tianji', 'index.mjs')], {
  cwd: ROOT,
  env: {
    ...process.env,
    POLARIS_URL: `ws://127.0.0.1:${PORT}/ws/device`,
    POLARIS_HTTP: `http://127.0.0.1:${PORT}`,
    POLARIS_DEVICE_FILE: path.join(tmp, 'device.json'),
    TIANJI_WORKSPACE: workspace,
    DEVICE_NAME: 'SDK Smoke Tianji',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
})
let tianjiLogs = ''
tianji.stdout.on('data', (d) => { tianjiLogs += d })
tianji.stderr.on('data', (d) => { tianjiLogs += d })

const base = `http://127.0.0.1:${PORT}`
let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}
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
async function waitFor(fn, ms = 20000, interval = 300) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, interval))
  }
  return false
}

try {
  check('service 启动', await waitFor(async () => {
    try { return (await api('/health')).json.ok } catch { return false }
  }, 20000), logs.slice(-500))
  const setup = await api('/api/setup', { method: 'POST', body: { username: 'owner', password: 'test1234' } })
  const token = setup.json.data.token

  const gotCode = await waitFor(() => /配对码：([A-Z0-9]{8})/.test(tianjiLogs), 20000)
  const code = [...tianjiLogs.matchAll(/配对码：([A-Z0-9]{8})/g)].pop()?.[1]
  check('Tianji 输出配对码', gotCode && !!code, tianjiLogs.slice(-500))
  await api('/api/pair/claim', { method: 'POST', token, body: { code } })
  const online = await waitFor(async () => {
    const r = await api('/api/devices', { token })
    return (r.json.data?.devices || []).some((d) => d.online)
  }, 20000)
  check('Tianji 上线', online)

  const chat = await api('/api/session/send', {
    method: 'POST',
    token,
    body: { text: '只回复一句话：你是通过 Claude Code SDK 运行的吗？' },
  })
  check('SDK 回合完成', chat.json.ok === true && String(chat.json.message?.text || '').length > 0, JSON.stringify(chat.json).slice(0, 800))
  check('消息标记 engine=sdk', chat.json.message?.meta?.engine === 'sdk', JSON.stringify(chat.json.message?.meta || {}))

  const history = await api('/api/session/history?limit=10', { token })
  const assistant = (history.json.data?.messages || []).reverse().find((m) => m.type === 'assistant')
  check('历史落盘 SDK 回复', !!assistant && assistant.meta?.engine === 'sdk')

  const toolChat = await api('/api/session/send', {
    method: 'POST',
    token,
    body: { text: '请调用 echo 工具，参数 text=hello-sdk，然后只回复工具结果。' },
  })
  check('SDK 工具回合完成', toolChat.json.ok === true, JSON.stringify(toolChat.json).slice(0, 800))
  const toolHistory = await api('/api/session/history?limit=30', { token })
  const toolMsgs = (toolHistory.json.data?.messages || []).filter((m) => m.type === 'tool')
  check('SDK 经 MCP 调到天玑工具', toolMsgs.some((m) => String(m.text).includes('hello-sdk')), JSON.stringify(toolMsgs).slice(0, 800))

  // 审批 + exec.run 链路依赖外部模型稳定性，默认只跑 SDK/MCP 基础链路。
  if (process.env.POLARIS_SDK_TEST_APPROVAL === '1') {
    const execSend = api('/api/session/send', {
      method: 'POST',
      token,
      body: { text: '请调用 exec.run 工具执行命令 `node -e "console.log(99)"`，然后只回复输出。' },
    })
    const gotApproval = await waitFor(async () => {
      const r = await api('/api/approvals', { token })
      return (r.json.data?.approvals || []).length > 0
    }, 30000)
    check('SDK 工具触发审批', gotApproval)
    if (gotApproval) {
      const approval = (await api('/api/approvals', { token })).json.data.approvals[0]
      const decision = await api(`/api/approvals/${approval.approvalId}/decision`, { method: 'POST', token, body: { approve: true } })
      check('审批决策成功', decision.json.ok === true, JSON.stringify(decision.json))
      const execResult = await Promise.race([
        execSend,
        new Promise((_, reject) => setTimeout(() => reject(new Error('exec.run 等待超时')), 90000)),
      ])
      check('审批后 exec.run 完成', execResult.json.ok === true, JSON.stringify(execResult.json).slice(0, 800))
      const execHistory = await api('/api/session/history?limit=50', { token })
      const execTools = (execHistory.json.data?.messages || []).filter((m) => m.type === 'tool')
      check('exec.run 结果落盘', execTools.some((m) => m.toolName === 'exec.run' && String(m.text).includes('"code":0')), JSON.stringify(execTools).slice(0, 1200))
    }
  }

  console.log(`\n结果：${passed} passed, ${failed} failed`)
  if (failed) {
    console.log(logs.slice(-3000))
    process.exitCode = 1
  }
} catch (err) {
  console.error('冒烟异常：', err)
  console.log(logs.slice(-3000))
  process.exitCode = 1
} finally {
  tianji.kill('SIGTERM')
  child.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 800))
  try { tianji.kill('SIGKILL') } catch {}
  try { child.kill('SIGKILL') } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

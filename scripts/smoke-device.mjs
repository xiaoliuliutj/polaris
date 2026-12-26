/**
 * 设备链路冒烟：service + Tianji 配对 → 设备上线 → 工具调用。
 * 使用 mock 模型，不需要真实 Key。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 17881
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-device-'))
const configFile = path.join(tmp, 'polaris.config.json')
const workspace = path.join(tmp, 'workspace')
fs.mkdirSync(workspace, { recursive: true })
const baseConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'polaris.config.json'), 'utf8'))
baseConfig.server.port = PORT
baseConfig.paths.dataDir = path.join(tmp, 'data')
baseConfig.paths.logsDir = path.join(tmp, 'logs')
baseConfig.paths.releasesDir = path.join(tmp, 'releases')
baseConfig.localExec = { enabled: false } // 本冒烟专测设备链路：关掉天枢本地优先
fs.writeFileSync(configFile, JSON.stringify(baseConfig, null, 2))

const service = spawn(process.execPath, [path.join(ROOT, 'service', 'index.mjs')], {
  cwd: ROOT,
  env: { ...process.env, POLARIS_CONFIG: configFile },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
})
let serviceLogs = ''
service.stdout.on('data', (d) => { serviceLogs += d })
service.stderr.on('data', (d) => { serviceLogs += d })

const tianji = spawn(process.execPath, [path.join(ROOT, 'packages', 'tianji', 'index.mjs')], {
  cwd: ROOT,
  env: {
    ...process.env,
    POLARIS_URL: `ws://127.0.0.1:${PORT}/ws/device`,
    POLARIS_HTTP: `http://127.0.0.1:${PORT}`,
    POLARIS_DEVICE_FILE: path.join(tmp, 'device.json'),
    TIANJI_WORKSPACE: workspace,
    DEVICE_NAME: 'Smoke Tianji',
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
  else { failed++; console.log(`❌ ${name} ${detail}`); }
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
async function waitFor(fn, ms = 15000, interval = 300) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, interval))
  }
  return false
}

try {
  const healthy = await waitFor(async () => {
    try { return (await api('/health')).json.ok } catch { return false }
  }, 15000)
  check('service 启动', healthy, serviceLogs.slice(-500))

  const setup = await api('/api/setup', { method: 'POST', body: { username: 'owner', password: 'test1234' } })
  check('setup 创建 owner', setup.json.ok)
  const token = setup.json.data.token

  const gotCode = await waitFor(() => /配对码：([A-Z0-9]{8})/.test(tianjiLogs), 15000)
  check('Tianji 输出配对码', gotCode, tianjiLogs.slice(-800))
  const code = [...tianjiLogs.matchAll(/配对码：([A-Z0-9]{8})/g)].pop()?.[1]
  if (!code) throw new Error('没有配对码')

  const claim = await api('/api/pair/claim', { method: 'POST', token, body: { code } })
  check('控制端批准配对', claim.json.ok, JSON.stringify(claim.json))

  const online = await waitFor(async () => {
    const r = await api('/api/devices', { token })
    return (r.json.data?.devices || []).some((d) => d.online && d.id === claim.json.data?.deviceId)
  }, 15000)
  check('设备上线', online, JSON.stringify(tianjiLogs.slice(-500)))

  const chat = await api('/api/session/send', {
    method: 'POST',
    token,
    body: { text: '[tool:echo] hello-from-device' },
  })
  check('工具调用回合完成', chat.json.ok === true, JSON.stringify(chat.json).slice(0, 800))

  const history = await api('/api/session/history?limit=50', { token })
  const toolMsgs = (history.json.data?.messages || []).filter((m) => m.type === 'tool')
  check('工具结果已落盘', toolMsgs.some((m) => String(m.text).includes('hello-from-device')), JSON.stringify(toolMsgs).slice(0, 800))

  console.log(`\n结果：${passed} passed, ${failed} failed`)
  if (failed) {
    console.log('\n--- service ---\n' + serviceLogs.slice(-2000))
    console.log('\n--- tianji ---\n' + tianjiLogs.slice(-2000))
    process.exitCode = 1
  }
} catch (err) {
  console.error('冒烟异常：', err)
  console.log(serviceLogs.slice(-2000))
  console.log(tianjiLogs.slice(-2000))
  process.exitCode = 1
} finally {
  tianji.kill('SIGTERM')
  service.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 600))
  try { tianji.kill('SIGKILL') } catch {}
  try { service.kill('SIGKILL') } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

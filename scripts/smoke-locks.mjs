/**
 * 工作区写锁冒烟：同一工作区并发 exec.run，第二个应被 TASK_WORKSPACE_LOCKED 拒绝。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 17885
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-lock-'))
const configFile = path.join(tmp, 'polaris.config.json')
const workspace = path.join(tmp, 'workspace')
fs.mkdirSync(workspace, { recursive: true })
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'polaris.config.json'), 'utf8'))
config.server.port = PORT
config.paths.dataDir = path.join(tmp, 'data')
config.paths.logsDir = path.join(tmp, 'logs')
config.paths.releasesDir = path.join(tmp, 'releases')
fs.writeFileSync(configFile, JSON.stringify(config, null, 2))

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
    DEVICE_NAME: 'Lock Tianji',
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
async function waitFor(fn, ms = 15000, interval = 300) {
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
  }, 15000), serviceLogs.slice(-500))

  const setup = await api('/api/setup', { method: 'POST', body: { username: 'owner', password: 'test1234' } })
  const token = setup.json.data.token

  const gotCode = await waitFor(() => /配对码：([A-Z0-9]{8})/.test(tianjiLogs), 15000)
  const code = [...tianjiLogs.matchAll(/配对码：([A-Z0-9]{8})/g)].pop()?.[1]
  check('获取配对码', gotCode && !!code, tianjiLogs.slice(-500))
  await api('/api/pair/claim', { method: 'POST', token, body: { code } })

  const online = await waitFor(async () => {
    const r = await api('/api/devices', { token })
    const list = r.json.data?.devices || []
    return list.some((d) => d.online && d.workspaceId)
  }, 15000)
  check('设备上线并上报工作区', online)

  const first = api('/api/device/call', {
    method: 'POST',
    token,
    body: {
      tool: 'exec.run',
      args: { cmd: 'node -e "const t=Date.now();while(Date.now()-t<2500){}"', timeoutMs: 10000 },
    },
  })
  await new Promise((r) => setTimeout(r, 500))

  const second = await api('/api/device/call', {
    method: 'POST',
    token,
    body: { tool: 'exec.run', args: { cmd: 'node -e "console.log(2)"', timeoutMs: 10000 } },
  })
  check('并发写入被锁拒绝', second.json.ok === false && second.json.error?.code === 'TASK_WORKSPACE_LOCKED', JSON.stringify(second.json))

  const firstResult = await first
  check('第一个写入完成', firstResult.json.ok === true, JSON.stringify(firstResult.json).slice(0, 400))

  const third = await api('/api/device/call', {
    method: 'POST',
    token,
    body: { tool: 'exec.run', args: { cmd: 'node -e "console.log(3)"', timeoutMs: 10000 } },
  })
  check('锁释放后可继续写入', third.json.ok === true, JSON.stringify(third.json).slice(0, 400))

  console.log(`\n结果：${passed} passed, ${failed} failed`)
  if (failed) {
    console.log(serviceLogs.slice(-2000))
    console.log(tianjiLogs.slice(-2000))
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
  await new Promise((r) => setTimeout(r, 700))
  try { tianji.kill('SIGKILL') } catch {}
  try { service.kill('SIGKILL') } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

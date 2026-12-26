/**
 * 天枢本地执行（local-first）冒烟
 *
 * 1) LocalExecutor 单元验证：fs.* / exec.run / 路径越界 / 受限路径 / 子进程 env 脱敏
 * 2) 端到端：无任何在线设备时，mock 模型触发 echo / exec.run 仍由天枢本地执行成功
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { LocalExecutor } from '../service/core/local-exec.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 17892
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-localexec-'))
const workspace = path.join(tmp, 'workspace')
fs.mkdirSync(workspace, { recursive: true })

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

/* ---------------- 1) LocalExecutor 单元 ---------------- */
try {
  fs.writeFileSync(path.join(workspace, '.env'), 'POLARIS_MODEL_KEY=should-not-leak\n')
  fs.writeFileSync(path.join(workspace, 'hello.js'), "console.log('hello-local-42')\n")
  fs.writeFileSync(path.join(workspace, 'leak.js'), "console.log('K=' + (process.env.POLARIS_MODEL_KEY || 'none'))\n")

  const exec = new LocalExecutor({
    workspace,
    limits: { maxReadBytes: 262144, outputMaxBytes: 1048576, maxListEntries: 500 },
    protect: (rel) => rel === '.env',
  })

  check('本地执行器可用', exec.available() && exec.has('exec.run') && exec.has('fs.write'))

  const echo = await exec.call('echo', { text: 'hi' }, { userId: 'u1' })
  check('echo 本地回显', echo.echo?.text === 'hi')

  const info = await exec.call('sys.info', {}, { userId: 'u1' })
  check('sys.info 指向本地工作区', info.executor === 'tianshu-local' && path.resolve(info.workspace) === path.resolve(workspace), JSON.stringify(info))

  const wr = await exec.call('fs.write', { path: 'note.txt', content: '来自天枢' }, { userId: 'u1' })
  const rd = await exec.call('fs.read', { path: 'note.txt' }, { userId: 'u1' })
  const ls = await exec.call('fs.list', { path: '.' }, { userId: 'u1' })
  check('fs.write → fs.read 回读一致', wr.hash === rd.hash && rd.content === '来自天枢')
  check('fs.list 列出文件并标注 protected', ls.entries.some((e) => e.name === 'note.txt') && ls.entries.some((e) => e.name === '.env' && e.protected === true), JSON.stringify(ls))

  let outside = false
  try { await exec.call('fs.read', { path: '../outside.txt' }, { userId: 'u1' }) } catch { outside = true }
  check('路径越界被拒', outside)

  let blockedRead = false
  try { await exec.call('fs.read', { path: '.env' }, { userId: 'u1' }) } catch { blockedRead = true }
  let blockedWrite = false
  try { await exec.call('fs.write', { path: '.env', content: 'x' }, { userId: 'u1' }) } catch { blockedWrite = true }
  check('受限路径读写被拒', blockedRead && blockedWrite)

  const run = await exec.call('exec.run', { cmd: 'node hello.js', timeoutMs: 20000 }, { userId: 'u1' })
  check('exec.run 本地执行并捕获输出', run.code === 0 && String(run.stdout).includes('hello-local-42'), JSON.stringify(run).slice(0, 400))

  const prev = process.env.POLARIS_MODEL_KEY
  process.env.POLARIS_MODEL_KEY = 'secret-should-not-leak'
  const leak = await exec.call('exec.run', { cmd: 'node leak.js', timeoutMs: 20000 }, { userId: 'u1' })
  if (prev === undefined) delete process.env.POLARIS_MODEL_KEY
  else process.env.POLARIS_MODEL_KEY = prev
  check('子进程 env 已剔除敏感变量', leak.code === 0 && String(leak.stdout).includes('K=none'), JSON.stringify(leak).slice(0, 400))
} catch (err) {
  check('LocalExecutor 单元执行', false, String(err?.stack || err))
}

/* ---------------- 2) 端到端：无设备时本地执行 ---------------- */
const configFile = path.join(tmp, 'polaris.config.json')
const baseConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'polaris.config.json'), 'utf8'))
const serviceWorkspace = path.join(tmp, 'service-workspace')
fs.mkdirSync(serviceWorkspace, { recursive: true })
fs.writeFileSync(path.join(serviceWorkspace, 'hello.js'), "console.log('run-from-tianshu')\n")
baseConfig.server.port = PORT
baseConfig.paths.dataDir = path.join(tmp, 'data')
baseConfig.paths.logsDir = path.join(tmp, 'logs')
baseConfig.paths.releasesDir = path.join(tmp, 'releases')
baseConfig.selfUpdate = { workspace: serviceWorkspace }
baseConfig.agent.requireApprovalTools = []
fs.writeFileSync(configFile, JSON.stringify(baseConfig, null, 2))

const child = spawn(process.execPath, [path.join(ROOT, 'service', 'index.mjs')], {
  cwd: ROOT,
  env: { ...process.env, POLARIS_CONFIG: configFile },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
})
let logs = ''
child.stdout.on('data', (d) => { logs += d })
child.stderr.on('data', (d) => { logs += d })

const base = `http://127.0.0.1:${PORT}`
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
async function waitFor(fn, ms = 15000, interval = 200) {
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
  check('service 启动', healthy, logs.slice(-500))

  const setup = await api('/api/setup', { method: 'POST', body: { username: 'owner', password: 'test1234' } })
  check('setup 创建 owner', setup.json.ok === true, JSON.stringify(setup.json).slice(0, 300))
  const token = setup.json.data.token

  const devs = await api('/api/devices', { token })
  check('没有任何在线设备', (devs.json.data?.devices || []).length === 0, JSON.stringify(devs.json).slice(0, 300))

  const echoChat = await api('/api/session/send', { method: 'POST', token, body: { text: '[tool:echo] local-ping' } })
  check('无设备时 echo 回合完成', echoChat.json.ok === true, JSON.stringify(echoChat.json).slice(0, 500))

  const execChat = await api('/api/session/send', { method: 'POST', token, body: { text: '[tool:exec.run] node hello.js', sessionId: 'exec-local' } })
  check('无设备时 exec.run 回合完成', execChat.json.ok === true, JSON.stringify(execChat.json).slice(0, 500))

  const history = await api('/api/session/history?limit=100', { token })
  const toolMsgs = (history.json.data?.messages || []).filter((m) => m.type === 'tool').map((m) => String(m.text))
  check('echo 由天枢本地执行', toolMsgs.some((t) => t.includes('local-ping')), JSON.stringify(toolMsgs).slice(0, 600))

  const execHistory = await api('/api/session/history?limit=100&sessionId=exec-local', { token })
  const execTools = (execHistory.json.data?.messages || []).filter((m) => m.type === 'tool').map((m) => String(m.text))
  check('exec.run 在天枢本地工作区执行', execTools.some((t) => t.includes('run-from-tianshu')), JSON.stringify(execTools).slice(0, 600))
} catch (err) {
  check('端到端执行', false, String(err?.stack || err))
} finally {
  child.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 600))
  try { child.kill('SIGKILL') } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed) {
  console.log('\n--- service ---\n' + logs.slice(-2000))
  process.exitCode = 1
}

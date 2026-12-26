/**
 * 审批持久化冒烟：未决审批在服务重启后落盘可见（expired + 提示），不可再决策。
 * 流程：起服务 → 触发审批 → 等 pending → 杀服务 → 重启 → 检查历史/提示/投递/决策拒绝。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 17888
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-apr-restart-'))
const configFile = path.join(tmp, 'polaris.config.json')
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'polaris.config.json'), 'utf8'))
config.server.port = PORT
config.agent.requireApprovalTools = ['memory.add']
config.agent.approvalTimeoutMs = 120000
config.paths.dataDir = path.join(tmp, 'data')
config.paths.logsDir = path.join(tmp, 'logs')
config.paths.releasesDir = path.join(tmp, 'releases')
fs.writeFileSync(configFile, JSON.stringify(config, null, 2))

let child = null
let logs = ''
function startService() {
  logs = ''
  child = spawn(process.execPath, [path.join(ROOT, 'service', 'index.mjs')], {
    cwd: ROOT,
    env: { ...process.env, POLARIS_CONFIG: configFile },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.stdout.on('data', (d) => { logs += d })
  child.stderr.on('data', (d) => { logs += d })
}
async function stopService() {
  if (!child) return
  const c = child
  child = null
  await new Promise((resolve) => {
    let done = false
    const finish = () => { if (!done) { done = true; resolve() } }
    c.once('exit', finish)
    try { c.kill('SIGTERM') } catch { finish() }
    setTimeout(() => {
      try { c.kill('SIGKILL') } catch {}
      setTimeout(finish, 500).unref?.()
    }, 2500).unref?.()
  })
}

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
async function waitFor(fn, ms = 15000, interval = 250) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (await fn()) return true } catch {}
    await new Promise((r) => setTimeout(r, interval))
  }
  return false
}

try {
  startService()
  check('service 启动（第一次）', await waitFor(async () => {
    try { return (await api('/health')).json.ok } catch { return false }
  }, 15000), logs.slice(-500))

  const setup = await api('/api/setup', { method: 'POST', body: { username: 'owner', password: 'test1234' } })
  const token = setup.json.data.token
  const userId = setup.json.data.user.id

  // 触发需要审批的工具（不 await：等审批会挂住）
  const pendingSend = api('/api/session/send', {
    method: 'POST',
    token,
    body: { text: '[tool:memory.add] 重启审批测试' },
  })
  pendingSend.catch(() => {})

  const gotPending = await waitFor(async () => {
    const r = await api('/api/approvals', { token })
    return (r.json.data?.approvals || []).length > 0
  }, 10000)
  check('工具触发审批（pending）', gotPending)
  const pendingList = (await api('/api/approvals', { token })).json.data.approvals
  const approvalId = pendingList[0]?.approvalId
  check('待审批项带 runId', !!pendingList[0]?.runId)

  // 重启服务
  await stopService()
  startService()
  check('service 重启就绪', await waitFor(async () => {
    try { return (await api('/health')).json.ok } catch { return false }
  }, 15000), logs.slice(-800))

  const after = await api('/api/approvals', { token })
  const afterData = after.json.data || {}
  check('重启后待审批列表为空', (afterData.approvals || []).length === 0, JSON.stringify(afterData.approvals || []).slice(0, 200))
  const rec = (afterData.recent || []).find((r) => r.approvalId === approvalId)
  check('重启后可在历史中看到该审批', !!rec, JSON.stringify(afterData.recent || []).slice(0, 300))
  check('历史里的未决审批已标 expired（SERVICE_RESTART）', rec?.status === 'expired' && rec?.resolution === 'SERVICE_RESTART', JSON.stringify(rec))

  const decide = await api(`/api/approvals/${approvalId}/decision`, { method: 'POST', token, body: { approve: true } })
  check('已失效审批不可再决策', decide.status === 400 && decide.json.ok === false, JSON.stringify(decide).slice(0, 200))

  const history = await api('/api/session/history?limit=50', { token })
  const sysMsgs = (history.json.data?.messages || []).filter((m) => m.type === 'system')
  check('会话里出现审批失效提示', sysMsgs.some((m) => String(m.text).includes('审批已失效（服务重启）')), JSON.stringify(sysMsgs).slice(0, 300))

  const delivery = await api('/api/delivery', { token })
  check('投递队列有 approval-expired', (delivery.json.data?.items || []).some((d) => d.kind === 'approval-expired'))

  const runs = await api('/api/runs?limit=10', { token })
  check('原 Run 已标 interrupted', (runs.json.data?.runs || []).some((r) => r.status === 'interrupted'), JSON.stringify((runs.json.data?.runs || []).map((r) => r.status)))

  const persisted = path.join(tmp, 'data', 'users', userId, 'approvals.json')
  check('审批记录已落盘', fs.existsSync(persisted))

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
  await stopService()
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

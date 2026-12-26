/**
 * 审批冒烟：高风险工具先挂起，HTTP 决策后继续。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 17883
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-apr-'))
const configFile = path.join(tmp, 'polaris.config.json')
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'polaris.config.json'), 'utf8'))
config.server.port = PORT
config.agent.requireApprovalTools = ['memory.add']
config.agent.approvalTimeoutMs = 10000
config.paths.dataDir = path.join(tmp, 'data')
config.paths.logsDir = path.join(tmp, 'logs')
config.paths.releasesDir = path.join(tmp, 'releases')
fs.writeFileSync(configFile, JSON.stringify(config, null, 2))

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
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, interval))
  }
  return false
}

try {
  check('service 启动', await waitFor(async () => {
    try { return (await api('/health')).json.ok } catch { return false }
  }, 15000), logs.slice(-500))

  const setup = await api('/api/setup', { method: 'POST', body: { username: 'owner', password: 'test1234' } })
  const token = setup.json.data.token

  const sendPromise = api('/api/session/send', {
    method: 'POST',
    token,
    body: { text: '[tool:memory.add] 审批写入记忆' },
  })

  const gotApproval = await waitFor(async () => {
    const r = await api('/api/approvals', { token })
    return (r.json.data?.approvals || []).length > 0
  }, 10000)
  check('工具触发审批', gotApproval)

  const pending = (await api('/api/approvals', { token })).json.data.approvals
  const approve = pending[0]
  const decision = await api(`/api/approvals/${approve.approvalId}/decision`, {
    method: 'POST',
    token,
    body: { approve: true },
  })
  check('审批通过', decision.json.ok && decision.json.data.approval.status === 'approved')

  const result = await sendPromise
  check('审批后回合完成', result.json.ok === true, JSON.stringify(result.json).slice(0, 500))

  const history = await api('/api/session/history?limit=50', { token })
  const toolMsgs = (history.json.data?.messages || []).filter((m) => m.type === 'tool')
  check('工具结果已执行', toolMsgs.some((m) => String(m.text).includes('审批写入记忆')))

  const memory = await api('/api/memory', { token })
  check('工具副作用已生效', (memory.json.data?.items || []).some((m) => m.content.includes('审批写入记忆')))

  // ---- 同工具审批一次后免审批 ----
  const allowlist1 = await api('/api/approvals/allowlist', { token })
  check('同意过的工具进入免审批列表', (allowlist1.json.data?.tools || []).some((t) => t.tool === 'memory.add'), JSON.stringify(allowlist1.json).slice(0, 300))

  const pendingBefore = (await api('/api/approvals', { token })).json.data?.approvals || []
  const second = await api('/api/session/send', {
    method: 'POST',
    token,
    body: { text: '[tool:memory.add] 免审批第二次', sessionId: 'approve-once-2' },
  })
  check('第二次同工具调用不再挂审批', second.json.ok === true && second.json.toolCalls === 1, JSON.stringify(second.json).slice(0, 400))
  const pendingAfter = (await api('/api/approvals', { token })).json.data?.approvals || []
  check('没有产生新的待审批', pendingBefore.length === 0 && pendingAfter.length === 0)
  const memory2 = await api('/api/memory', { token })
  check('第二次调用直接生效', (memory2.json.data?.items || []).some((m) => m.content.includes('免审批第二次')))

  // ---- 撤销免审批后恢复审批 ----
  const revoke = await api('/api/approvals/allowlist/memory.add', { method: 'DELETE', token })
  check('撤销免审批记录', revoke.json.ok === true && !(revoke.json.data?.tools || []).some((t) => t.tool === 'memory.add'), JSON.stringify(revoke.json).slice(0, 300))
  const thirdPromise = api('/api/session/send', {
    method: 'POST',
    token,
    body: { text: '[tool:memory.add] 撤销后又要审批', sessionId: 'approve-once-3' },
  })
  const gotThirdApproval = await waitFor(async () => {
    const r = await api('/api/approvals', { token })
    return (r.json.data?.approvals || []).length > 0
  }, 10000)
  check('撤销后再调用重新触发审批', gotThirdApproval)
  const pend3 = ((await api('/api/approvals', { token })).json.data?.approvals || [])[0]
  await api(`/api/approvals/${pend3.approvalId}/decision`, { method: 'POST', token, body: { approve: true } })
  const third = await thirdPromise
  check('重新审批后回合完成', third.json.ok === true, JSON.stringify(third.json).slice(0, 300))

  console.log(`\n结果：${passed} passed, ${failed} failed`)
  if (failed) {
    console.log(logs.slice(-2000))
    process.exitCode = 1
  }
} catch (err) {
  console.error('冒烟异常：', err)
  console.log(logs.slice(-3000))
  process.exitCode = 1
} finally {
  child.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 600))
  try { child.kill('SIGKILL') } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

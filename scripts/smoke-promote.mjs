/**
 * 前台 Run 转后台（promote）冒烟：
 * 用 mock 的 [slow] 延迟 2 秒，期间把 Run 投影成 Task，结束后 Task 自动完成。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 17886
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-promote-'))
const configFile = path.join(tmp, 'polaris.config.json')
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'polaris.config.json'), 'utf8'))
config.server.port = PORT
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
async function waitFor(fn, ms = 15000, interval = 200) {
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

  const badHistoryLimit = await api('/api/session/history?limit=-2', { token })
  const badRunsLimit = await api('/api/runs?limit=NaN', { token })
  const badTasksLimit = await api('/api/tasks?limit=-2', { token })
  check('列表 limit 非法值回退到安全范围',
    badHistoryLimit.json.ok && (badHistoryLimit.json.data?.messages || []).length <= 1 &&
    badRunsLimit.json.ok && (badRunsLimit.json.data?.runs || []).length === 0 &&
    badTasksLimit.json.ok && (badTasksLimit.json.data?.tasks || []).length === 0)

  const sendPromise = api('/api/session/send', {
    method: 'POST',
    token,
    body: { text: '[slow] 转后台测试' },
  })

  const gotRun = await waitFor(async () => {
    const r = await api('/api/runs?status=running', { token })
    return (r.json.data?.runs || []).length > 0
  }, 5000)
  check('前台 Run 正在执行', gotRun)

  const runs = await api('/api/runs?status=running', { token })
  const runId = runs.json.data.runs[0].runId
  const promote = await api(`/api/runs/${encodeURIComponent(runId)}/promote`, { method: 'POST', token, body: {} })
  check('Run 转后台', promote.json.ok && promote.json.data.task.runId === runId, JSON.stringify(promote.json).slice(0, 500))
  const taskId = promote.json.data.task.taskId

  const sent = await sendPromise
  check('原 Run 正常结束', sent.json.ok === true, JSON.stringify(sent.json).slice(0, 400))

  const done = await waitFor(async () => {
    const r = await api(`/api/tasks/${encodeURIComponent(taskId)}`, { token })
    return r.json.data?.task?.status === 'completed'
  }, 5000)
  check('Task 自动完成', done)

  const task = await api(`/api/tasks/${encodeURIComponent(taskId)}`, { token })
  check('Task 结果已回填', (task.json.data?.task?.result?.text || '').includes('转后台测试'))
  check('Task 租约已释放', task.json.data?.task?.lease === null)

  // 手动把任务改成 interrupted，验证恢复
  const taskFile = path.join(tmp, 'data', 'users', setup.json.data.user.id, 'tasks', `${taskId}.json`)
  const raw = JSON.parse(fs.readFileSync(taskFile, 'utf8'))
  raw.status = 'interrupted'
  raw.lease = null
  fs.writeFileSync(taskFile, JSON.stringify(raw, null, 2))
  const resume = await api(`/api/tasks/${encodeURIComponent(taskId)}/resume`, { method: 'POST', token, body: {} })
  check('中断任务可恢复', resume.json.ok === true, JSON.stringify(resume.json).slice(0, 400))
  const resumed = await waitFor(async () => {
    const r = await api(`/api/tasks/${encodeURIComponent(taskId)}`, { token })
    return r.json.data?.task?.status === 'completed'
  }, 5000)
  check('恢复后重新完成', resumed)

  // 取消正在执行的后台任务：回合结束后的 finalize 不能把 cancelled 覆盖成 failed。
  const cancelCreate = await api('/api/tasks', {
    method: 'POST',
    token,
    body: { prompt: '[slow] 取消后台任务测试' },
  })
  const cancelTaskId = cancelCreate.json.data?.task?.taskId
  const cancelRunning = await waitFor(async () => {
    const r = await api(`/api/tasks/${encodeURIComponent(cancelTaskId || '')}`, { token })
    return r.json.data?.task?.status === 'running'
  }, 5000)
  const cancel = await api(`/api/tasks/${encodeURIComponent(cancelTaskId || '')}/cancel`, { method: 'POST', token, body: {} })
  check('运行中后台任务可取消', cancelRunning && cancel.json.ok === true && cancel.json.data?.cancelled === true, JSON.stringify(cancel.json))
  const cancelled = await waitFor(async () => {
    const r = await api(`/api/tasks/${encodeURIComponent(cancelTaskId || '')}`, { token })
    return r.json.data?.task?.status === 'cancelled'
  }, 5000)
  check('取消结果不会被回合收尾覆盖', cancelled)

  // 插话（steering）
  const steerSend = api('/api/session/send', {
    method: 'POST',
    token,
    body: { text: '[slow] 插话测试' },
  })
  const gotSteerRun = await waitFor(async () => {
    const r = await api('/api/runs?status=running', { token })
    return (r.json.data?.runs || []).length > 0
  }, 5000)
  const steerRuns = await api('/api/runs?status=running', { token })
  const steerRunId = steerRuns.json.data.runs[0]?.runId
  const instruct = await api(`/api/runs/${encodeURIComponent(steerRunId)}/instruct`, {
    method: 'POST',
    token,
    body: { text: '补充要求：再说明一句' },
  })
  check('运行中插话被接受', gotSteerRun && instruct.json.ok, JSON.stringify(instruct.json))
  const steerResult = await steerSend
  check('插话后回合完成', steerResult.json.ok === true)
  const steerHistory = await api('/api/session/history?limit=50', { token })
  const steering = (steerHistory.json.data?.messages || []).find((m) => m.meta?.steering)
  check('插话落盘为 steering 消息', !!steering && steering.text.includes('补充要求'))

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

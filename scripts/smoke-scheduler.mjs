/**
 * 调度冒烟：日程提醒 + 定时任务 + Run 记录。
 * tick 最少 5 秒；测试约 15 秒。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 17882
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-sched-'))
const configFile = path.join(tmp, 'polaris.config.json')
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'polaris.config.json'), 'utf8'))
config.server.port = PORT
config.scheduler.tickMs = 5000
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
  }, 15000), logs.slice(-500))

  const setup = await api('/api/setup', { method: 'POST', body: { username: 'owner', password: 'test1234' } })
  check('setup', setup.json.ok)
  const token = setup.json.data.token
  const userId = setup.json.data.user.id

  const startAt = new Date(Date.now() + 1500).toISOString()
  const sch = await api('/api/schedules', { method: 'POST', token, body: { title: '调度冒烟日程', startAt, remindBeforeMinutes: 0 } })
  check('创建日程', sch.json.ok, JSON.stringify(sch.json))

  const cron = await api('/api/cron', {
    method: 'POST',
    token,
    body: { id: 'smoke-cron', prompt: '定时任务冒烟', schedule: { type: 'daily', hour: 9, minute: 0 } },
  })
  check('创建定时任务', cron.json.ok, JSON.stringify(cron.json))

  // 把 nextRunAt 改成过去，触发一次
  const cronFile = path.join(tmp, 'data', 'users', userId, 'cron.json')
  const cronData = JSON.parse(fs.readFileSync(cronFile, 'utf8'))
  cronData.items[0].nextRunAt = new Date(Date.now() - 1000).toISOString()
  fs.writeFileSync(cronFile, JSON.stringify(cronData, null, 2))

  const reminded = await waitFor(async () => {
    const r = await api('/api/runs?limit=20', { token })
    return (r.json.data?.runs || []).some((x) => x.source === 'cron' && String(x.instruction).includes('调度冒烟日程'))
  }, 20000, 500)
  check('日程提醒回合已执行', reminded)

  const cronRan = await waitFor(async () => {
    const r = await api('/api/runs?limit=20', { token })
    return (r.json.data?.runs || []).some((x) => x.source === 'cron' && String(x.instruction) === '定时任务冒烟')
  }, 20000, 500)
  check('定时任务回合已执行', cronRan)

  // 定时任务 / 日程提醒的 prompt 是内部指令：可以进 Run 记录，但不能当作用户消息写进会话（聊天里不该出现提示词）
  const hist = await api('/api/session/history?limit=100', { token })
  const histMsgs = hist.json.data?.messages || []
  const leakedPrompt = histMsgs.filter((m) => m.type === 'user' && /\[日程提醒\]|定时任务冒烟/.test(String(m.text || '')))
  check('内部回合提示词不进会话消息流', leakedPrompt.length === 0, JSON.stringify(leakedPrompt.map((m) => String(m.text).slice(0, 40))))

  // 轮次在消息落盘后才收尾（finish），等两个 Run 都到终态再断言
  await waitFor(async () => {
    const r = await api('/api/runs?limit=20', { token })
    const list = r.json.data?.runs || []
    return list.length >= 2 && list.every((x) => x.status === 'completed')
  }, 10000, 300)
  const runs = await api('/api/runs?limit=20', { token })
  const runList = runs.json.data?.runs || []
  check('Run 记录已落盘', runList.length >= 2 && runList.every((r) => r.status === 'completed'), JSON.stringify(runList.map((r) => r.status)))

  const runsDetail = runList[0] ? await api(`/api/runs/${runList[0].runId}`, { token }) : { json: {} }
  check('Run 详情含步骤事件', (runsDetail.json.data?.events || []).some((e) => e.type === 'step.start'))

  const delivery = await api('/api/delivery', { token })
  check('投递队列有日程/任务结果', (delivery.json.data?.items || []).length >= 2)

  const taskCreate = await api('/api/tasks', { method: 'POST', token, body: { prompt: '后台任务冒烟' } })
  check('创建后台任务', taskCreate.json.ok, JSON.stringify(taskCreate.json))
  const taskDone = await waitFor(async () => {
    const r = await api(`/api/tasks/${taskCreate.json.data.task.taskId}`, { token })
    return r.json.data?.task?.status === 'completed'
  }, 10000, 300)
  check('后台任务完成', taskDone)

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
  child.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 600))
  try { child.kill('SIGKILL') } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

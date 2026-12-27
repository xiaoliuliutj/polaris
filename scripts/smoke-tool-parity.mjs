/**
 * 工具补齐冒烟（秒级，不启动服务）：cron.* / persona / my_location / restart
 * —— 对齐 Jarvis 的 cron__* / persona / my_location / restart__*
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { CronStore } from '../service/core/cron-store.mjs'
import { ToolRegistry } from '../service/core/tools.mjs'
import { readUserContext } from '../service/core/user-context.mjs'
import { personaFile } from '../service/core/paths.mjs'

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-tool-parity-'))
const dataDir = path.join(tmp, 'data')

try {
  const cronStore = new CronStore(dataDir, { timezone: 'Asia/Shanghai' })
  const devices = {
    failLocation: false,
    calls: [],
    async call(userId, tool, args) {
      this.calls.push({ userId, tool, args })
      if (tool === 'android.location') {
        if (devices.failLocation) throw new Error('没有在线设备')
        return { lat: 40.113241, lon: 116.298451, accuracy: 40, provider: 'network', ageSec: 5, fresh: true }
      }
      throw new Error(`unknown device tool ${tool}`)
    },
    list: () => [],
  }
  const config = { scheduler: { timezone: 'Asia/Shanghai' }, server: { controlPort: 65500, controlHost: '127.0.0.1' }, limits: {} }
  const tools = new ToolRegistry({ devices, memory: {}, files: {}, config, dataDir, cronStore })
  const ctx = { userId: 'u1', role: 'owner' }

  // ---- 工具都在 schemas 里 ----
  const names = tools.schemas({ userId: 'u1', role: 'owner' }).map((t) => t.name)
  check('schemas 含 cron.* / persona.* / my_location / restart',
    ['cron.add', 'cron.list', 'cron.update', 'cron.delete', 'persona.get', 'persona.update', 'my_location', 'restart'].every((n) => names.includes(n)),
    names.join(','))

  // ---- cron.* ----
  const add1 = await tools.execute('cron.add', {
    id: 'daily-test',
    prompt: '每天 9 点说早安',
    summary: '早安问候',
    schedule: { type: 'daily', hour: 9, minute: 0 },
  }, ctx)
  const job1 = cronStore.get('u1', 'daily-test')
  check('cron.add 创建任务并算出下次触发', add1.ok === true && !!job1 && job1.schedule.type === 'daily' && !!job1.nextRunAt, JSON.stringify(job1))

  const add2 = await tools.execute('cron.add', {
    prompt: '一次性提醒',
    schedule: { type: 'at', at: '2030-01-01 08:00' },
  }, ctx)
  const items2 = cronStore.list('u1')
  const job2 = items2.find((c) => c.prompt === '一次性提醒')
  check('cron.add 一次性 at 字符串按本地时区转时间戳', add2.ok === true && !!job2 && job2.schedule.type === 'at' && job2.schedule.at === Date.parse('2030-01-01T08:00:00+08:00'), JSON.stringify(job2?.schedule))

  let badErr = ''
  try { await tools.execute('cron.add', { prompt: 'x', schedule: { type: 'nope' } }, ctx) } catch (err) { badErr = err.message }
  check('cron.add 非法 schedule 明确报错', /schedule\.type/.test(badErr), badErr)

  const list1 = await tools.execute('cron.list', {}, ctx)
  check('cron.list 返回任务列表', list1.ok === true && /daily-test/.test(list1.data) && /一次性提醒/.test(list1.data), String(list1.data).slice(0, 200))

  const upd = await tools.execute('cron.update', { id: 'daily-test', enabled: false, summary: '改过的简介' }, ctx)
  const job1b = cronStore.get('u1', 'daily-test')
  check('cron.update 改启停/简介', upd.ok === true && job1b.enabled === false && job1b.summary === '改过的简介', JSON.stringify(job1b))

  const upd2 = await tools.execute('cron.update', { id: 'daily-test', schedule: { type: 'weekly', dayOfWeek: 1, hour: 8, minute: 30 } }, ctx)
  const job1c = cronStore.get('u1', 'daily-test')
  check('cron.update 改 schedule 重算 nextRunAt', upd2.ok === true && job1c.schedule.type === 'weekly' && job1c.schedule.dayOfWeek === 1 && !!job1c.nextRunAt, JSON.stringify(job1c?.schedule))

  let updMiss = ''
  try { await tools.execute('cron.update', { id: 'no-such', enabled: true }, ctx) } catch (err) { updMiss = err.message }
  check('cron.update 找不到任务报错', /找不到定时任务/.test(updMiss), updMiss)

  const del1 = await tools.execute('cron.delete', { id: 'daily-test' }, ctx)
  check('cron.delete 删除任务', del1.ok === true && !cronStore.get('u1', 'daily-test') && cronStore.list('u1').length === 1, JSON.stringify(cronStore.list('u1').map((c) => c.id)))

  // ---- persona ----
  const p0 = await tools.execute('persona.get', {}, ctx)
  check('persona.get 无文件时返回占位', p0.ok === true && /还没有设置人设/.test(p0.data), String(p0.data))
  const p1 = await tools.execute('persona.update', { content: '# 新的人设\n说话温柔一点' }, ctx)
  check('persona.update 写入 persona.md', p1.ok === true && fs.readFileSync(personaFile(dataDir, 'u1'), 'utf8').includes('说话温柔一点'))
  const p2 = await tools.execute('persona.get', {}, ctx)
  check('persona.get 读回新内容', p2.ok === true && p2.data.includes('说话温柔一点'))

  // ---- my_location ----
  const loc1 = await tools.execute('my_location', {}, ctx)
  const loc1j = JSON.parse(loc1.data)
  check('my_location 优先手机定位并写入主人状态', loc1.ok === true && loc1j.source === 'phone' && loc1j.lat === 40.113241 && readUserContext(dataDir, 'u1').location?.lat === 40.113241, String(loc1.data).slice(0, 200))

  devices.failLocation = true
  const loc2 = await tools.execute('my_location', { forceRefresh: true }, ctx)
  const loc2j = JSON.parse(loc2.data)
  check('my_location 手机不在线时退回最近一次位置', loc2.ok === true && loc2j.source === 'user-context' && loc2j.lat === 40.113241, String(loc2.data).slice(0, 200))

  // 没有位置记录时明确报错
  let locErr = ''
  try { await tools.execute('my_location', {}, { userId: 'u-noloc', role: 'owner' }) } catch (err) { locErr = err.message }
  check('my_location 无手机无记录时明确报错', /无法检测位置/.test(locErr), locErr)

  // ---- restart（本地起一个假 supervisor 控制口） ----
  let restartHits = 0
  const srv = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/restart') {
      restartHits++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
      return
    }
    res.statusCode = 404
    res.end()
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = srv.address().port
  const cfg2 = { ...config, server: { controlPort: port, controlHost: '127.0.0.1' } }
  const tools2 = new ToolRegistry({ devices, memory: {}, files: {}, config: cfg2, dataDir, cronStore })

  tools2.setActiveRuns(() => 0)
  const r1 = await tools2.execute('restart', {}, ctx)
  await new Promise((resolve) => setTimeout(resolve, 300))
  check('restart 无活跃回合：立即请求 supervisor /restart', r1.ok === true && /已请求重启/.test(r1.data) && restartHits === 1, `${r1.data} hits=${restartHits}`)

  let active = 1
  tools2.setActiveRuns(() => active)
  const r2 = await tools2.execute('restart', {}, ctx)
  await new Promise((resolve) => setTimeout(resolve, 300))
  check('restart 有活跃回合：排队等回合结束', r2.ok === true && /已安排重启/.test(r2.data) && restartHits === 1, `${r2.data} hits=${restartHits}`)
  active = 0
  await new Promise((resolve) => setTimeout(resolve, 1200))
  check('restart 回合结束（activeRuns=0）后触发', restartHits === 2, `hits=${restartHits}`)
  srv.close()

  // ---- admin_request（天权 App 审批 → 天玑 admin.exec） ----
  const adminDevices = {
    calls: [],
    async call(userId, tool, args) {
      this.calls.push({ userId, tool, args })
      if (tool === 'admin.setup') return { ok: true, already: false, taskName: 'PolarisAdminBridge', message: '已注册计划任务 PolarisAdminBridge（最高权限，按需运行）' }
      if (tool === 'admin.status') return { taskName: 'PolarisAdminBridge', registered: true, lastRunId: 'r1' }
      if (tool === 'admin.exec') return { ok: true, exitCode: 0, timedOut: false, durationMs: 42, stdout: 'hello from admin', stderr: '' }
      throw new Error(`unknown ${tool}`)
    },
    list: () => [],
  }
  let approvalDecision = { approved: true }
  let approvalRequests = []
  const emitted = []
  const fakeApprovals = {
    create(req) {
      approvalRequests.push(req)
      return { approval: { approvalId: 'apr-test', ...req, status: 'pending' }, wait: Promise.resolve(approvalDecision) }
    },
  }
  const adminTools = new ToolRegistry({
    devices: adminDevices, memory: {}, files: {}, config, dataDir, cronStore,
    approvals: fakeApprovals, emit: (userId, type, data) => emitted.push({ userId, type, data }),
  })

  // 非 owner 不可用
  let forbidden = ''
  try { await adminTools.execute('admin_request', { action: 'run', summary: 'x', command: 'whoami' }, { userId: 'u1', role: 'user' }) } catch (err) { forbidden = err.message }
  check('admin_request 仅 owner 可用', /仅 owner 可用/.test(forbidden), forbidden)

  // setup / status
  const setupRes = await adminTools.execute('admin_request', { action: 'setup' }, ctx)
  check('admin_request setup 走天玑 admin.setup', setupRes.ok === true && /PolarisAdminBridge/.test(setupRes.data) && adminDevices.calls.some((c) => c.tool === 'admin.setup'), String(setupRes.data))
  const statusRes = await adminTools.execute('admin_request', { action: 'status' }, ctx)
  check('admin_request status 走天玑 admin.status', statusRes.ok === true && /registered/.test(statusRes.data), String(statusRes.data))

  // run：审批通过 → admin.exec，且发 approval.request 事件
  approvalDecision = { approved: true }
  const runOk = await adminTools.execute('admin_request', { summary: '看看主机名', command: 'hostname' }, { ...ctx, runId: 'run1', sessionId: 's1' })
  check('admin_request run：审批通过后执行并返回输出', runOk.ok === true && /执行成功/.test(runOk.data) && /hello from admin/.test(runOk.data), String(runOk.data))
  check('admin_request 推 approval.request 事件且带 reason=summary', emitted.some((e) => e.type === 'approval.request' && e.data.approval?.reason === '看看主机名') && approvalRequests.length === 1, JSON.stringify(emitted.map((e) => e.type)))

  // run：审批拒绝 → 不执行
  approvalDecision = { approved: false, reason: 'DENIED' }
  const before = adminDevices.calls.filter((c) => c.tool === 'admin.exec').length
  const runDeny = await adminTools.execute('admin_request', { summary: '删点东西', command: 'Remove-Item x' }, ctx)
  const after = adminDevices.calls.filter((c) => c.tool === 'admin.exec').length
  check('admin_request run：主人拒绝则不执行', runDeny.ok === true && /拒绝了本次管理员授权/.test(runDeny.data) && after === before, String(runDeny.data))

  // run：缺 summary / command 报错
  let missErr = ''
  try { await adminTools.execute('admin_request', { command: 'hostname' }, ctx) } catch (err) { missErr = err.message }
  check('admin_request run：缺 summary 明确报错', /缺少 summary/.test(missErr), missErr)

} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1

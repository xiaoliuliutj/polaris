/**
 * auto-evolve 开关 + 任务化冒烟（code 通道）：
 *   1) 默认关闭：_chainNext = disabled；_users 不包含未开开关的用户
 *   2) auto_evolve 工具 status/on/off：持久化 workspace/auto-evolve-config.json，立即生效
 *   3) 打开后 _chainNext 通过 CodeBridge 派发 source=auto-evolve 任务（requirement=AUTO_EVOLVE_GOAL）
 *   4) 有未结束 auto-evolve 任务（ready/queued）时不重复派单（busy）
 *   5) code.task.result(ready) → 写状态 nextEvolveAt 并安排续派；quota 错误 → 当日 quotaExhausted 停派
 *   6) 关闭开关清掉定时器，不再派单
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CodeBridge } from '../service/core/code-bridge.mjs'
import { SubagentAutopilot, AUTOPILOT_CONSTANTS } from '../service/core/subagent-autopilot.mjs'
import { readAutoEvolveToggle, setAutoEvolveToggle } from '../service/core/auto-evolve-toggle.mjs'
import { EventHub } from '../service/core/events.mjs'
import { ToolRegistry } from '../service/core/tools.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-autoevolve-'))
const dataDir = path.join(tmp, 'data')
const userId = 'u_owner'
fs.mkdirSync(path.join(dataDir, 'users', userId, 'workspace'), { recursive: true })
const stateFile = path.join(dataDir, 'users', userId, 'workspace', 'auto-evolve-state.json')
const toggleFile = path.join(dataDir, 'users', userId, 'workspace', 'auto-evolve-config.json')
fs.writeFileSync(stateFile, JSON.stringify({ date: '2000-01-01', quotaExhausted: false }))

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

const events = new EventHub()
const sent = []
const device = { id: 'dev_1', userId, online: true, caps: ['code.v1'], ws: { send(t) { sent.push(JSON.parse(t)) } } }
const devices = { devices: new Map([['dev_1', device]]) }
const wakes = []
const codeBridge = new CodeBridge({
  config: { code: { enabled: true, wakeMain: true, deployRef: 'main' } },
  dataDir,
  events,
  sessionStore: { getCurrentId: () => 'default' },
  getConversation: () => ({ runTurn: (input) => { wakes.push(input); return Promise.resolve({ ok: true }) } }),
  devices,
  selfUpdate: { async requestUpdate() { return { ok: true } } },
  log: { error(...a) { console.error('[cb]', ...a) } },
})

const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
const makes = []
const fakeSubagent = {
  _dispatchGate: () => null,
  list: () => [],
  dispatch: async (uid, args) => { makes.push(args); return { taskId: 'sub_next', status: 'queued' } },
}
const config = { scheduler: { timezone: 'Asia/Shanghai' }, subagent: { autopilotIntervalMinutes: 0, autopilotStartHour: 0 }, code: { enabled: true } }
const autopilot = new SubagentAutopilot({ config, dataDir, subagent: fakeSubagent, codeBridge, getConversation: () => null, logger: { error() {} } })
codeBridge.setOnTaskResult((uid, task, card) => autopilot.onCodeTaskResult(uid, task, card))

// 1) 默认关闭
check('默认开关关闭', readAutoEvolveToggle(dataDir, userId).enabled === false && !fs.existsSync(toggleFile))
check('默认 _users 为空', autopilot._users().length === 0)
const d0 = await autopilot._chainNext(userId)
check('关闭时 _chainNext 返回 disabled', d0?.action === 'disabled', JSON.stringify(d0))

// 2) auto_evolve 工具 on/off/status
const tools = new ToolRegistry({
  devices: { devices: new Map() },
  memory: null, files: null,
  config: { code: { enabled: true }, agent: {}, limits: {} },
  dataDir,
  autopilot,
})
const tOn = await tools.execute('auto_evolve', { action: 'on' }, { userId, role: 'owner' })
check('auto_evolve on 写开关并 kick 派单', tOn.data.enabled === true && readAutoEvolveToggle(dataDir, userId).enabled === true && tOn.data.kick?.action === 'dispatched', JSON.stringify(tOn.data))
check('kick 通过 CodeBridge 派发 auto-evolve 任务', sent.some((m) => m.type === 'code.task.request' && m.payload.source === 'auto-evolve' && m.payload.requirement === AUTOPILOT_CONSTANTS.AUTO_EVOLVE_GOAL))
const st1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
check('派单后状态文件写今天与 taskId', st1.date === today && st1.taskId && st1.status === 'dispatched')
check('开关打开后 _users 包含该用户', autopilot._users().includes(userId))

// 4) busy：已有 ready/queued 任务不重复派
const n2 = sent.filter((m) => m.type === 'code.task.request').length
const busy = await autopilot._chainNext(userId)
check('已有未结束 auto-evolve 任务时 busy 不重复派单', busy?.action === 'busy' && sent.filter((m) => m.type === 'code.task.request').length === n2, JSON.stringify(busy))

// 5) 结果 ready → 续派调度；quota → 停派
const taskId = st1.taskId
codeBridge.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.task.result', payload: { taskId, resultCard: { taskId, kind: 'change', status: 'ready', summary: '改完一步', commit: 'abc' } } } })
await new Promise((r) => setTimeout(r, 10))
const st2 = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
check('ready 结果触发续派调度与状态更新', st2.status === 'ready' && st2.lastTaskId === taskId, JSON.stringify(st2))
if (autopilot.timers.has(userId)) clearTimeout(autopilot.timers.get(userId))
check('ready 结果唤醒主会话问合并/推送/上线', wakes.some((w) => /是否要合并\/推送\/上线/.test(w.text)))
// 模拟任务完成（merged）后可再派一单
codeBridge.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.task.result', payload: { taskId, resultCard: { taskId, kind: 'change', status: 'merged', summary: '已合并', commit: 'abc' } } } })
await new Promise((r) => setTimeout(r, 10))
if (autopilot.timers.has(userId)) clearTimeout(autopilot.timers.get(userId))
const n3 = sent.filter((m) => m.type === 'code.task.request').length
const next = await autopilot._chainNext(userId)
check('merged 后可继续派下一单', next?.action === 'dispatched' && sent.filter((m) => m.type === 'code.task.request').length === n3 + 1, JSON.stringify(next))

// quota 结果
const task2 = JSON.parse(fs.readFileSync(stateFile, 'utf8')).taskId
codeBridge.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.task.result', payload: { taskId: task2, resultCard: { taskId: task2, kind: 'change', status: 'failed', error: 'quota_exhausted: 403 预扣费额度失败', summary: '额度耗尽' } } } })
await new Promise((r) => setTimeout(r, 10))
const st3 = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
check('quota 错误标记当日停派', st3.date === today && st3.quotaExhausted === true, JSON.stringify(st3))
const quotaBlocked = await autopilot._chainNext(userId)
check('quotaExhausted 后拦单', quotaBlocked?.action === 'stop-quota', JSON.stringify(quotaBlocked))

// 6) off
const tOff = await tools.execute('auto_evolve', { action: 'off' }, { userId, role: 'owner' })
check('auto_evolve off 关闭开关', tOff.data.enabled === false && readAutoEvolveToggle(dataDir, userId).enabled === false)
const tStatus = await tools.execute('auto_evolve', { action: 'status' }, { userId, role: 'owner' })
check('auto_evolve status 返回关闭', tStatus.data.enabled === false)
// 非 owner 拒绝
let denied = false
try { await tools.execute('auto_evolve', { action: 'on' }, { userId, role: 'user' }) } catch { denied = true }
check('非 owner 不能操作 auto_evolve', denied)

console.log(`\n${failed ? '❌' : '✅'} smoke-code-autoevolve: ${passed} passed, ${failed} failed`)
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
process.exit(failed ? 1 : 0)

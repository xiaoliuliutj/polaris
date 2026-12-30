/**
 * 云端代码控制面（CodeBridge）冒烟：不启动服务、不连设备。
 * 覆盖：
 *   1) 主会话 pc.code_task → 离线入 outbox；设备 hello（code.v1）后补发；原始需求原样透传
 *   2) code.task.event / code.task.result → 云端投影 + 账本 + 唤醒主会话（ready 必须问是否合并/推送/上线）+ 去重
 *   3) code.task.question → 待回答；pc.code_answer → code.answer 下发；重复回答幂等
 *   4) pc.code_command merge/push/deploy → 下发 merge/push；PC 报 push ok → 云端触发 self.update git 部署 → 唤醒上线结果
 *   5) pc.code_command interrupt → 下发；command.result 回报
 *   6) code.heartbeat → 状态投影 + heartbeat.ack
 *   7) pc.code_status 返回活动任务/问题/最近结果
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CodeBridge } from '../service/core/code-bridge.mjs'
import { EventHub } from '../service/core/events.mjs'
import { CODE_CAP } from '../packages/shared/protocol.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-codebridge-'))
const dataDir = path.join(tmp, 'data')
fs.mkdirSync(dataDir, { recursive: true })

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

const userId = 'u_owner'
const events = new EventHub()
const emitted = []
events.on(userId, (ev) => emitted.push(ev))

const sentToPc = []
let deviceOnline = false
const fakeDevice = {
  id: 'dev_1', userId, online: true, caps: ['echo', CODE_CAP],
  ws: { send(text) { sentToPc.push(JSON.parse(text)) } },
}
const devices = { devices: new Map() }
const wakes = []
const fakeConversation = {
  runTurn(input) { wakes.push(input); return Promise.resolve({ ok: true }) },
}
const selfUpdateCalls = []
const deliveryBytes = Buffer.from([0, 255, 1, 2, 127])
const deliveryFile = path.join(tmp, 'generated.bin')
fs.writeFileSync(deliveryFile, deliveryBytes)
let archivedDelivery = false
let archivedFailedCandidate = false
let failDeliveryWrite = false
let deviceWrittenBytes = null
const fileStore = {
  get(owner, fileId) {
    if (owner !== userId) return null
    if (fileId === 'out_1') return { id: fileId, name: 'generated.bin', box: archivedDelivery ? 'sent' : 'outbox', path: deliveryFile }
    if (fileId === 'out_2') return { id: fileId, name: 'retry.bin', box: archivedFailedCandidate ? 'sent' : 'outbox', path: deliveryFile }
    return null
  },
  archiveOutbound(owner, fileId) {
    if (owner !== userId) return false
    if (fileId === 'out_1' && !archivedDelivery) { archivedDelivery = true; return true }
    if (fileId === 'out_2' && !archivedFailedCandidate) { archivedFailedCandidate = true; return true }
    return false
  },
}
let manifestCommit = 'abc1234'
let selfUpdateCommit = 'abc1234'
let healthCommit = 'abc1234'
let healthOk = true
const selfUpdate = {
  async requestUpdate(req) {
    selfUpdateCalls.push(req)
    return { ok: true, current: 'rel_test', commit: selfUpdateCommit, health: healthCommit === null ? undefined : { ok: healthOk, body: { commit: healthCommit } } }
  },
}
const sessionStore = { getCurrentId: () => 'default' }

const cb = new CodeBridge({
  config: { code: { enabled: true, wakeMain: true, deployRef: 'main' } },
  dataDir,
  fileStore,
  events,
  sessionStore,
  getConversation: () => fakeConversation,
  devices,
  selfUpdate,
  healthCheck: () => ({ ok: healthOk, body: { commit: healthCommit } }),
  log: { error: (...a) => console.error('[cb]', ...a) },
})
cb._manifestCommit = () => manifestCommit
devices.call = async (_owner, tool, args) => {
  if (failDeliveryWrite) throw new Error('PC fs.write denied')
  const bytes = args.encoding === 'base64' ? Buffer.from(args.content, 'base64') : Buffer.from(args.content)
  deviceWrittenBytes = bytes
  return { path: args.path, bytes: bytes.length, hash: (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex'), tool }
}

// 1) 离线派单 → outbox → 设备上线补发
const r1 = cb.requestTask(userId, { kind: 'change', requirement: '把首页标题改成 北极星', context: '上下文X' })
check('离线派单返回 queued 且 pcOnline=false', r1.status === 'queued' && r1.sent === false && r1.pcOnline === false, JSON.stringify(r1))
check('离线派单进入 outbox', (cb._load(userId).outbox || []).length === 1)

devices.devices.set('dev_1', fakeDevice)
cb.onDeviceHello(userId, 'dev_1', ['echo', CODE_CAP])
const reqMsg = sentToPc.find((m) => m.type === 'code.task.request')
check('设备 hello 后补发 code.task.request', !!reqMsg && reqMsg.payload.taskId === r1.taskId)
check('原始需求原样透传', reqMsg?.payload?.requirement === '把首页标题改成 北极星' && reqMsg?.payload?.context === '上下文X')
check('设备 hello 后请求快照', sentToPc.some((m) => m.type === 'code.snapshot.request'))

const delivery = await cb.requestTask(userId, { kind: 'computer', requirement: '把生成文件放桌面', fileId: 'out_1', targetPath: 'C:\\Users\\owner\\Desktop\\generated.bin' })
check('computer 任务通过 fs.write 投送并归档 sent', delivery.status === 'done' && archivedDelivery && delivery.delivery.bytes === deliveryBytes.length && delivery.delivery.targetPath.endsWith('generated.bin'))
check('PC fs.write 收到完整二进制字节', delivery.delivery.bytes === deliveryBytes.length && deviceWrittenBytes.equals(deliveryBytes))
failDeliveryWrite = true
let writeFailed = false
try { await cb.requestTask(userId, { kind: 'computer', requirement: '投送失败样例', fileId: 'out_2', targetPath: 'C:\\Users\\owner\\Desktop\\failed.bin' }) } catch (err) { writeFailed = /denied/.test(err.message) }
check('写入失败返回原因且 outbox 文件保留', writeFailed && !archivedFailedCandidate)
let invalidDeliveryFailed = false
try { await cb.requestTask('other_user', { kind: 'computer', requirement: '投送', fileId: 'out_1', targetPath: 'C:\\Desktop\\x' }) } catch (err) { invalidDeliveryFailed = /outbox/.test(err.message) }
check('非当前用户 outbox 文件拒绝', invalidDeliveryFailed)
failDeliveryWrite = false

// 2) 事件 + 结果 → 投影/账本/唤醒
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.task.event', payload: { taskId: r1.taskId, agentId: 'web', seq: 2, event: 'status', data: { status: 'running', step: 'dev' } } } })
let t = cb._load(userId).tasks[r1.taskId]
check('task.event 更新状态与时间线', t.status === 'running' && t.agentId === 'web' && t.timeline.length >= 2)

const card = { taskId: r1.taskId, kind: 'change', status: 'ready', summary: '已改标题', commit: 'deadbeef', branch: 'work/web', tests: [{ name: 'smoke', status: 'pass' }], filesChanged: ['web/index.html'] }
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.task.result', payload: { taskId: r1.taskId, resultCard: card } } })
t = cb._load(userId).tasks[r1.taskId]
check('task.result 写回结果卡', t.status === 'ready' && t.resultCard.commit === 'deadbeef' && t.commit === 'deadbeef')
check('task.result 进账本', cb._load(userId).ledger.some((x) => x.taskId === r1.taskId && x.status === 'ready'))
check('ready 唤醒主会话', wakes.length === 2 && /是否要合并\/推送\/上线/.test(wakes[1].text) && /已改标题/.test(wakes[1].text), JSON.stringify(wakes.map((w) => w.text.slice(0, 80))))
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.task.result', payload: { taskId: r1.taskId, resultCard: card } } })
check('重复 result 不重复唤醒', wakes.length === 2)
check('pc.code_status 列出 ready 任务', cb.status(userId).activeTasks.some((x) => x.taskId === r1.taskId && x.status === 'ready'))

// 3) 问题 / 回答
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.task.question', payload: { questionId: 'q1', taskId: r1.taskId, kind: 'requirement_conflict', question: '参数 maxConcurrent 取 2 还是 4？', options: ['2', '4'] } } })
check('question 存储并置任务 waiting_user', cb._load(userId).questions.q1?.status === 'pending' && cb._load(userId).tasks[r1.taskId].status === 'waiting_user')
check('question 唤醒主会话提问', wakes.length === 3 && /需要主人拍板/.test(wakes[2].text) && /q1/.test(wakes[2].text))
const a1 = cb.answer(userId, { questionId: 'q1', answer: '取 4' })
check('pc.code_answer 下发 code.answer', a1.ok && a1.sent && sentToPc.some((m) => m.type === 'code.answer' && m.payload.answer === '取 4' && m.payload.questionId === 'q1'))
check('question 标记 answered', cb._load(userId).questions.q1.status === 'answered' && cb._load(userId).questions.q1.answer === '取 4')

// 4) 合并/推送/上线
const c1 = cb.command(userId, { taskId: r1.taskId, actions: ['merge', 'push', 'deploy'], note: '合并推送上线' })
const cmdMsg = sentToPc.find((m) => m.type === 'code.command' && m.payload.commandId === c1.commandId)
check('command 只下发 merge/push 给 PC（deploy 云端执行）', cmdMsg && JSON.stringify(cmdMsg.payload.actions) === JSON.stringify(['merge', 'push']))
check('deploy 未提前触发', selfUpdateCalls.length === 0)
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.command.result', payload: { commandId: c1.commandId, ok: true, data: { commit: 'abc1234', actions: [{ action: 'merge', ok: true }, { action: 'push', ok: true, commit: 'abc1234' }] } } } })
await new Promise((r) => setTimeout(r, 20))
check('push 成功后云端触发 self.update mode=git', selfUpdateCalls.length === 1 && selfUpdateCalls[0].mode === 'git' && selfUpdateCalls[0].ref === 'main', JSON.stringify(selfUpdateCalls))
check('上线完成唤醒主会话', wakes.some((w) => /代码上线完成/.test(w.text) && /abc1234/.test(w.text)))
const st = cb.status(userId)
check('deployedCommit 更新', st.deployedCommit === 'abc1234')
const deployCalls = selfUpdateCalls.length
const wakeAfterDeploy = wakes.length
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.command.result', payload: { commandId: c1.commandId, ok: true, data: { commit: 'abc1234', actions: [{ action: 'merge', ok: true }, { action: 'push', ok: true, commit: 'abc1234' }] } } } })
check('重复回执不重复部署或唤醒', selfUpdateCalls.length === deployCalls && wakes.length === wakeAfterDeploy)
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.command.result', payload: { commandId: 'cc_unknown', ok: true, data: { actions: [{ action: 'push', ok: true, commit: 'unknown' }] } } } })
check('未知回执不创建命令', !cb._load(userId).commands.cc_unknown && selfUpdateCalls.length === deployCalls)

// 离线命令保留，hello 后按原 commandId 重投
fakeDevice.online = false
const offline = cb.command(userId, { taskId: r1.taskId, actions: ['interrupt'] })
check('离线命令保留 pending', offline.sent === false && cb._load(userId).commands[offline.commandId]?.status === 'pending')
fakeDevice.online = true
const beforeOfflineResend = sentToPc.length
cb.onDeviceHello(userId, 'dev_1', ['echo', CODE_CAP])
const resent = sentToPc.slice(beforeOfflineResend).find((m) => m.type === 'code.command' && m.payload.commandId === offline.commandId)
check('hello 重投使用原 commandId', !!resent && resent.payload.commandId === offline.commandId)

// push 失败、旧 commit 均不能上线
const pushFail = cb.command(userId, { taskId: r1.taskId, actions: ['merge', 'push', 'deploy'] })
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.command.result', payload: { commandId: pushFail.commandId, ok: true, data: { actions: [{ action: 'merge', ok: false, error: 'merge rejected' }, { action: 'push', ok: true, commit: 'newcommit' }] } } } })
check('push 失败不部署', cb._load(userId).commands[pushFail.commandId]?.status === 'failed' && selfUpdateCalls.length === deployCalls)
manifestCommit = 'newcommit'
selfUpdateCommit = 'newcommit'
healthCommit = 'oldhealth'
const healthMismatch = cb.command(userId, { taskId: r1.taskId, actions: ['push', 'deploy'] })
const wakeBeforeHealthMismatch = wakes.length
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.command.result', payload: { commandId: healthMismatch.commandId, ok: true, data: { actions: [{ action: 'push', ok: true, commit: 'newcommit' }] } } } })
await new Promise((r) => setTimeout(r, 20))
check('health commit 不一致失败且唤醒失败', cb._load(userId).commands[healthMismatch.commandId]?.status === 'failed' && wakes.length === wakeBeforeHealthMismatch + 1 && emitted.some((e) => e.type === 'code.deploy' && e.status === 'failed'))
healthCommit = 'newcommit'
healthOk = false
const healthNotOk = cb.command(userId, { taskId: r1.taskId, actions: ['push', 'deploy'] })
const wakeBeforeHealthNotOk = wakes.length
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.command.result', payload: { commandId: healthNotOk.commandId, ok: true, data: { actions: [{ action: 'push', ok: true, commit: 'newcommit' }] } } } })
await new Promise((r) => setTimeout(r, 20))
check('health ok=false 即使 commit 相等也失败', cb._load(userId).commands[healthNotOk.commandId]?.status === 'failed' && wakes.length === wakeBeforeHealthNotOk + 1)
healthOk = true
healthCommit = null
const healthMissing = cb.command(userId, { taskId: r1.taskId, actions: ['push', 'deploy'] })
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.command.result', payload: { commandId: healthMissing.commandId, ok: true, data: { actions: [{ action: 'push', ok: true, commit: 'newcommit' }] } } } })
await new Promise((r) => setTimeout(r, 20))
check('health commit 缺失失败', cb._load(userId).commands[healthMissing.commandId]?.status === 'failed')
manifestCommit = 'f12f5d8'
selfUpdateCommit = 'f12f5d8'
healthCommit = 'f12f5d8'
const stale = cb.command(userId, { taskId: r1.taskId, actions: ['push', 'deploy'] })
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.command.result', payload: { commandId: stale.commandId, ok: true, data: { actions: [{ action: 'push', ok: true, commit: 'newcommit' }] } } } })
await new Promise((r) => setTimeout(r, 20))
check('旧 commit 部署误报为失败', cb._load(userId).commands[stale.commandId]?.status === 'failed' && !emitted.some((e) => e.type === 'code.deploy' && e.status === 'ok' && e.commit === 'f12f5d8'))
manifestCommit = 'newcommit'
selfUpdateCommit = 'newcommit'
healthCommit = 'newcommit'
const fresh = cb.command(userId, { taskId: r1.taskId, actions: ['push', 'deploy'] })
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.command.result', payload: { commandId: fresh.commandId, ok: true, data: { actions: [{ action: 'push', ok: true, commit: 'newcommit' }] } } } })
await new Promise((r) => setTimeout(r, 20))
check('成功 commit 才部署完成', cb._load(userId).commands[fresh.commandId]?.status === 'deployed' && cb.status(userId).deployedCommit === 'newcommit')
const bootState = cb._load(userId)
bootState.commands.cc_boot = { commandId: 'cc_boot', status: 'deploying', expectedCommit: 'newcommit', createdAt: new Date().toISOString() }
bootState.deploying = { commandId: 'cc_boot', expectedCommit: 'newcommit', pid: process.pid + 1, startedAt: new Date().toISOString() }
cb._save(userId)
const cbBoot = new CodeBridge({ config: { code: { enabled: true, wakeMain: true } }, dataDir, events, sessionStore, getConversation: () => fakeConversation, devices, selfUpdate, healthCheck: () => ({ ok: false, body: { commit: 'oldhealth' } }), log: { error: (...a) => console.error('[cb-boot]', ...a) } })
cbBoot._manifestCommit = () => 'newcommit'
cbBoot.notifyBootDeploy()
check('重启收尾 health commit 不一致恢复失败', cbBoot._load(userId).commands.cc_boot?.status === 'failed')
const bootStateOk = cbBoot._load(userId)
bootStateOk.commands.cc_boot_ok = { commandId: 'cc_boot_ok', status: 'deploying', expectedCommit: 'newcommit', createdAt: new Date().toISOString() }
bootStateOk.deploying = { commandId: 'cc_boot_ok', expectedCommit: 'newcommit', pid: process.pid + 1, startedAt: new Date().toISOString() }
cbBoot._save(userId)
const cbBootOk = new CodeBridge({ config: { code: { enabled: true, wakeMain: true } }, dataDir, events, sessionStore, getConversation: () => fakeConversation, devices, selfUpdate, healthCheck: () => ({ ok: true, body: { commit: 'newcommit' } }), log: { error: (...a) => console.error('[cb-boot-ok]', ...a) } })
cbBootOk._manifestCommit = () => 'newcommit'
cbBootOk.notifyBootDeploy()
check('重启收尾 manifest 与 health commit 一致成功', cbBootOk._load(userId).commands.cc_boot_ok?.status === 'deployed')

// 5) 打断
const r2 = cb.requestTask(userId, { kind: 'change', requirement: '第二个需求' })
const c2 = cb.command(userId, { agentId: 'web', actions: ['interrupt'] })
const intMsg = sentToPc.find((m) => m.type === 'code.command' && m.payload.commandId === c2.commandId)
check('interrupt 指令下发', intMsg && intMsg.payload.agentId === 'web' && intMsg.payload.actions[0] === 'interrupt')
const wBefore = wakes.length
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.command.result', payload: { commandId: c2.commandId, ok: false, error: 'not_running' } } })
check('command.result 失败回报并唤醒主会话', wakes.length === wBefore + 1 && /指令失败/.test(wakes[wakes.length - 1].text))

// 6) 心跳
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.heartbeat', payload: { repoHead: 'aaa', originMain: 'bbb', dirty: false, activeCodex: 2, queueLen: 1, managerStatus: 'ok', computerUseStatus: 'idle', version: '0.3.1' } } })
check('heartbeat 投影', cb._load(userId).heartbeat.activeCodex === 2 && cb.status(userId).heartbeat.queueLen === 1)
check('heartbeat.ack 回发 deployedCommit', sentToPc.some((m) => m.type === 'code.heartbeat.ack'))

// 只 deploy 指令
const c3 = cb.command(userId, { actions: ['deploy'] })
await new Promise((r) => setTimeout(r, 20))
check('仅 deploy 指令不触发上线', c3.deployQueued === true && selfUpdateCalls.length === 6 && cb._load(userId).commands[c3.commandId]?.status === 'failed')

// 未知动作
let bad = false
try { cb.command(userId, { actions: ['rm-rf'] }) } catch { bad = true }
check('非法动作被拒绝', bad)

// 快照
cb.handleDeviceMessage({ userId, deviceId: 'dev_1', msg: { type: 'code.snapshot', payload: { agents: { web: { agentId: 'web', topic: 'web', status: 'idle' } }, tasks: { ct_x: { kind: 'change', status: 'ready', agentId: 'web' } } } } })
check('snapshot 更新 agents/tasks', cb.status(userId).agents.some((a) => a.agentId === 'web') && !!cb._load(userId).tasks.ct_x)

console.log(`\n${failed ? '❌' : '✅'} smoke-code-bridge: ${passed} passed, ${failed} failed`)
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
process.exit(failed ? 1 : 0)

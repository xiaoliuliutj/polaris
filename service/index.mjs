/**
 * Tianshu（天枢）入口：组合根
 *
 * 只做装配，不放业务逻辑：
 *   HTTP → http-api.mjs
 *   WS 客户端 → channels/client.mjs
 *   WS 设备 → channels/device.mjs
 *   会话/记忆/模型/工具 → core/*
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { loadConfig } from '../packages/shared/config.mjs'
import { PROTOCOL_VERSION } from '../packages/shared/protocol.mjs'
import { AuthStore } from './auth.mjs'
import { attachWebSocket } from './ws-server.mjs'
import { createHttpHandler } from './http-api.mjs'
import { attachClientChannel } from './channels/client.mjs'
import { attachDeviceChannel } from './channels/device.mjs'
import { createV1Handler } from './compat/v1-http.mjs'
import { attachV1Channel } from './compat/v1-ws.mjs'
import { connectControl } from './control-client.mjs'
import { SessionStore } from './core/session-store.mjs'
import { MemoryStore } from './core/memory-store.mjs'
import { RunStore } from './core/run-store.mjs'
import { ScheduleStore } from './core/schedule-store.mjs'
import { CronStore } from './core/cron-store.mjs'
import { DeliveryStore } from './core/delivery-store.mjs'
import { Scheduler } from './core/scheduler.mjs'
import { TaskStore } from './core/task-store.mjs'
import { TaskService } from './core/tasks.mjs'
import { SubagentService } from './core/subagent.mjs'
import { SubagentAutopilot } from './core/subagent-autopilot.mjs'
import { CodeBridge } from './core/code-bridge.mjs'
import { ApprovalManager } from './core/approvals.mjs'
import { FileStore } from './core/files.mjs'
import { UsageStore } from './core/usage-store.mjs'
import { ModelStore } from './core/model-store.mjs'
import { ContextStore } from './core/context-store.mjs'
import { LedgerStore } from './core/ledger-store.mjs'
import { WorkspaceLockManager } from './core/locks.mjs'
import { runMigrations } from './core/migrate.mjs'
import { DeviceManager } from './core/devices.mjs'
import { LocalExecutor } from './core/local-exec.mjs'
import { EventHub } from './core/events.mjs'
import { ToolRegistry } from './core/tools.mjs'
import { refreshUserToolSchemas } from './core/user-tools.mjs'
import { ConversationService } from './core/conversation.mjs'
import { createDeviceEventHandler } from './core/device-events.mjs'
import { createEmailWatcher } from './core/email-watcher.mjs'
import { createModelClient } from './core/model.mjs'
import { SelfUpdateManager, resolveSelfUpdatePaths } from './core/self-update.mjs'
import { killAllWarmSessions } from './core/agent-sdk.mjs'
import { syncCloudMirror } from './core/code-mirror.mjs'

const ROOT = path.dirname(import.meta.dirname)
const config = loadConfig(ROOT)
const DATA = config._dataDir
fs.mkdirSync(DATA, { recursive: true })
const migration = await runMigrations(DATA)
if (migration.applied?.length) {
  console.log(`[tianshu] migrations applied: ${migration.applied.join(', ')} (schema ${migration.from} → ${migration.to})`)
}

let version = '0.0.0'
try {
  version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
} catch {}

const startedAt = Date.now()
let releaseManifest = null
try { releaseManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')) } catch {}
const releaseInfo = { commit: releaseManifest?.gitCommit || null, builtAt: releaseManifest?.builtAt || null }
const auth = new AuthStore(DATA)
const sessions = new SessionStore(DATA)
const memory = new MemoryStore(DATA)
const runStore = new RunStore(DATA)
const scheduleStore = new ScheduleStore(DATA, { timezone: config.scheduler.timezone })
const cronStore = new CronStore(DATA, { timezone: config.scheduler.timezone })
const deliveryStore = new DeliveryStore(DATA, { queueMax: config.delivery.queueMax })
const taskStore = new TaskStore(DATA)
const approvals = new ApprovalManager({ timeoutMs: config.agent.approvalTimeoutMs, dataDir: DATA })
const files = new FileStore(DATA, { maxUploadMb: config.storage.maxUploadMb })
const usageStore = new UsageStore(DATA)
const modelStore = new ModelStore(DATA)
const contextStore = new ContextStore(DATA)
const ledgerStore = new LedgerStore(DATA, { timezone: config.scheduler.timezone })
const interrupted = runStore.scanInterrupted()
if (interrupted.length) console.log(`[tianshu] marked ${interrupted.length} running run(s) interrupted`)
const interruptedTasks = taskStore.scanInterrupted()
if (interruptedTasks.length) console.log(`[tianshu] marked ${interruptedTasks.length} task(s) interrupted`)
const events = new EventHub()
const subagent = new SubagentService({
  config,
  dataDir: DATA,
  events,
  logger: console,
  deliveryStore,
  sessionStore: sessions,
  flush: (userId) => scheduler?.flush(userId),
})
const expiredApprovals = approvals.recoverOnBoot()
if (expiredApprovals.length) {
  console.log(`[tianshu] marked ${expiredApprovals.length} pending approval(s) expired after restart`)
  for (const rec of expiredApprovals) {
    sessions.append(rec.userId, 'default', {
      type: 'system',
      role: 'system',
      text: `审批已失效（服务重启）：${rec.tool}（Run ${rec.runId} 已中断）`,
      meta: { approvalId: rec.approvalId, runId: rec.runId, resolution: 'SERVICE_RESTART' },
    })
    deliveryStore.enqueue(rec.userId, {
      kind: 'approval-expired',
      content: `审批已失效（服务重启）：${rec.tool}`,
      meta: { approvalId: rec.approvalId, runId: rec.runId },
    })
  }
}
const locks = new WorkspaceLockManager({ ttlMs: 60000 })
const model = createModelClient(config)
// 自更新管理器（工具执行时才用到 conversation，闭包延迟取）
// 两层边界：coreDir 是不可变核心（只读调用 build-release）；root 是可写源码工作区（self.write/构建来源）
let conversationRef = null
const selfPaths = resolveSelfUpdatePaths({ releaseRoot: ROOT, config })
const selfUpdate = new SelfUpdateManager({
  root: selfPaths.workspace,
  coreDir: selfPaths.coreDir,
  config,
  dataDir: DATA,
  getConversation: () => conversationRef,
  log: (...args) => console.log('[self-update]', ...args),
})
console.log(`[tianshu] self-update workspace=${selfPaths.workspace} core=${selfPaths.coreDir}`)
// 云端 src 镜像跟随 origin/main（见 service/core/code-mirror.mjs 注释）
if (config.code?.enabled) syncCloudMirror(selfPaths.workspace, { log: console }).catch(() => {})
try { selfUpdate.reconcileOnBoot() } catch {}
// 天枢本地执行器（local-first）：工作区默认取 selfUpdate 工作区，保护规则沿用同一套受限路径
const localWorkspace = config.localExec.workspace
  ? path.resolve(config._root, config.localExec.workspace)
  : selfPaths.workspace
const localExec = config.localExec.enabled && !config.code?.enabled
  ? new LocalExecutor({
      workspace: localWorkspace,
      limits: config.limits,
      locks,
      protect: localWorkspace === path.resolve(selfPaths.workspace)
        ? (rel) => selfUpdate.isProtectedPath(rel)
        : null,
    })
  : null
console.log(`[tianshu] local-exec ${localExec ? `workspace=${localExec.workspace}` : 'disabled'}`)
const codeBridge = new CodeBridge({
  config,
  dataDir: DATA,
  events,
  deliveryStore,
  fileStore: files,
  sessionStore: sessions,
  getConversation: () => conversation,
  devices: null,
  selfUpdate,
  healthCheck: () => ({ ok: true, body: { commit: releaseInfo.commit } }),
})
const devices = new DeviceManager({
  locks,
  localExec,
  onDevicesChanged: (userId) => events.emit(userId, 'device_list', { devices: devices.list(userId) }),
})
codeBridge.devices = devices
const tools = new ToolRegistry({
  devices,
  memory,
  files,
  config,
  selfUpdate,
  localExec,
  dataDir: DATA,
  scheduleStore,
  cronStore,
  approvals,
  subagent,
  codeBridge,
  emit: (userId, type, data) => events.emit(userId, type, data),
})
refreshUserToolSchemas(DATA)
  .then((names) => { if (names.length) console.log(`[tianshu] refreshed user tool schemas: ${names.join(', ')}`) })
  .catch(() => {})
const conversation = new ConversationService({
  config,
  root: config._root,
  dataDir: DATA,
  sessions,
  memory,
  model,
  modelStore,
  contextStore,
  files,
  tools,
  devices,
  runStore,
  approvals,
  usageStore,
  scheduleStore,
  getUserRole: (userId) => auth.getUserById?.(userId)?.role || 'user',
  emit: (userId, type, data) => events.emit(userId, type, data),
})
conversationRef = conversation
tools.setActiveRuns(() => conversation.activeCount())
try { codeBridge.notifyBootDeploy?.() } catch {}
const scheduler = new Scheduler({
  config,
  auth,
  scheduleStore,
  cronStore,
  deliveryStore,
  sessionStore: sessions,
  conversation,
  events,
  memory,
  ledgerStore,
})
// 子代理自动驾驶员：事件驱动的 auto-evolve 续派 / 额度停机 / 失败唤醒（替代定时 AI 轮询）
const subagentAutopilot = new SubagentAutopilot({
  config,
  dataDir: DATA,
  subagent,
  codeBridge,
  getConversation: () => conversation,
})
tools.setAutopilot(subagentAutopilot)
subagent.setTerminalHandler((userId, task) => subagentAutopilot.onTerminal(userId, task))
codeBridge.setOnTaskResult((userId, task, card) => subagentAutopilot.onCodeTaskResult?.(userId, task, card))
const handleDeviceEvent = createDeviceEventHandler({
  ledgerStore,
  deliveryStore,
  scheduler,
  conversation,
  events,
})
const emailWatcher = createEmailWatcher({
  dataDir: DATA,
  auth,
  conversation,
  deliveryStore,
  scheduler,
})
const taskService = new TaskService({
  taskStore,
  runStore,
  conversation,
  deliveryStore,
  events,
})

const runtime = { draining: false }

async function drain(deadlineMs = 60000) {
  runtime.draining = true
  scheduler.stop()
  taskService.stop()
  subagent.stop('服务 drain，任务被系统取消')
  emailWatcher.stop()
  const deadline = Date.now() + deadlineMs
  while (Date.now() < deadline) {
    const active = conversation.activeCount()
    if (active === 0) return { drained: true, activeRuns: 0 }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return { drained: false, activeRuns: conversation.activeCount(), timeout: true }
}

const controlClient = connectControl({
  config,
  version,
  startedAt,
  getStatus: () => ({ activeRuns: conversation.activeCount(), draining: runtime.draining }),
  onDrain: drain,
})

const v1 = createV1Handler({
  config,
  dataDir: DATA,
  runtime,
  version,
  auth,
  sessions,
  runStore,
  scheduleStore,
  cronStore,
  approvals,
  files,
  usageStore,
  modelStore,
  contextStore,
  ledgerStore,
  conversation,
  devices,
  tools,
})

const handler = createHttpHandler({
  config,
  releaseInfo,
  dataDir: DATA,
  webDir: path.join(ROOT, 'web'),
  runtime,
  version,
  startedAt,
  auth,
  sessions,
  memory,
  runStore,
  scheduleStore,
  cronStore,
  deliveryStore,
  scheduler,
  taskService,
  approvals,
  files,
  usageStore,
  conversation,
  devices,
  v1,
})
const server = http.createServer(handler)

attachWebSocket(server, { path: '/ws/client' }, (conn) => {
  attachClientChannel({ conn, auth, events, sessions, devices, conversation, config, scheduler, approvals, runtime })
})

// /ws：Jarvis App 前端通道（token 在 query 里；事件形状按 /app/ 前端）
attachWebSocket(server, { path: '/ws' }, (conn, req) => {
  attachV1Channel({ conn, req, auth, events, runStore, approvals, subagent })
})

attachWebSocket(server, { path: '/ws/device' }, (conn) => {
  attachDeviceChannel({ conn, auth, devices, events, config, onDeviceEvent: handleDeviceEvent, onCodeMessage: (x) => codeBridge.handleDeviceMessage(x), onCodeHello: (x) => codeBridge.onDeviceHello(x.userId, x.deviceId, x.caps) })
})

server.listen(config.server.port, config.server.host, () => {
  console.log(`[tianshu] listening on ${config.server.host}:${config.server.port} version=${version} pid=${process.pid}`)
  console.log(`[tianshu] protocol=${PROTOCOL_VERSION} model=${config.model.provider}:${config.model.model}`)
  if (!auth.hasUsers()) {
    console.log('[tianshu] 尚未初始化：请先 POST /api/setup（仅本机）创建 owner')
  }
  scheduler.start()
  subagent.start()
  subagentAutopilot.start()
  emailWatcher.start()
  taskService.start()
})

function shutdown(signal) {
  console.log(`[tianshu] ${signal} received, shutting down`)
  try { killAllWarmSessions(signal) } catch {}
  scheduler.stop()
  taskService.stop()
  subagent.stop(`${signal} 服务停止或部署重启，任务被系统取消`)
  emailWatcher.stop()
  controlClient.close()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 3000).unref()
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

/**
 * Tianji（PC 执行器，Windows）
 *
 * 首次运行：申请配对码 → 控制端批准 → 保存设备令牌
 * 之后：WSS 长连 → auth → hello → 心跳 → call / exec
 *
 * 环境变量：
 *   POLARIS_URL           ws://127.0.0.1:17780/ws/device
 *   POLARIS_HTTP          http://127.0.0.1:17780（默认由 URL 推导）
 *   POLARIS_DEVICE_FILE   ~/.polaris/device.json
 *   TIANJI_WORKSPACE      默认工作区（相对路径与 exec 默认 cwd 的基准；绝对路径可访问任意目录）
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { PROTOCOL_VERSION } from '../shared/protocol.mjs'
import { createTools, TIANJI_CAPS } from './tools.mjs'
import { ExecSessions } from './exec.mjs'
import { loadConfig } from '../shared/config.mjs'
import { loadWorkerConfig } from './code/daemon.mjs'
import { CodeDaemon } from './code/daemon.mjs'

const ROOT = path.resolve(import.meta.dirname, '../..')
const config = loadConfig(ROOT)
const URL = process.env.POLARIS_URL || `ws://${config.server.host}:${config.server.port}/ws/device`
const HTTP_BASE = process.env.POLARIS_HTTP || URL.replace(/^ws/, 'http').replace(/\/ws\/device.*$/, '')
const DEVICE_NAME = process.env.DEVICE_NAME || 'Tianji (PC)'
const DEVICE_FILE = process.env.POLARIS_DEVICE_FILE || path.join(os.homedir(), '.polaris', 'device.json')
const WORKSPACE = path.resolve(process.env.TIANJI_WORKSPACE || process.cwd())
const WORKSPACE_ID = crypto.createHash('sha256').update(WORKSPACE.toLowerCase()).digest('hex').slice(0, 16)
const WORKSPACE_NAME = path.basename(WORKSPACE)
const CAPS = TIANJI_CAPS

const tools = createTools({ workspace: WORKSPACE, limits: config.limits })
// PC 代码 worker（docs/PC-CODE-WORKER-DESIGN.md）：配置存在时启用；不存在时保持纯天玑执行器
const workerConfig = loadWorkerConfig()
let codeDaemon = null
let sendForDaemon = null
const execs = new ExecSessions({
  safePath: tools.safePath,
  killTree: tools.killTree,
  maxOutputBytes: config.limits.outputMaxBytes,
})

let ws = null
let closedByUser = false
let device = loadDevice()
let connecting = false

function loadDevice() {
  try { return JSON.parse(fs.readFileSync(DEVICE_FILE, 'utf8')) } catch { return null }
}
function saveDevice(d) {
  fs.mkdirSync(path.dirname(DEVICE_FILE), { recursive: true })
  fs.writeFileSync(DEVICE_FILE, JSON.stringify(d, null, 2), { mode: 0o600 })
}
function clearDevice() {
  try { fs.rmSync(DEVICE_FILE, { force: true }) } catch {}
  device = null
}
function send(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj))
}
if (workerConfig) {
  codeDaemon = new CodeDaemon({ config: workerConfig, send: (obj) => send(obj), log: console })
  codeDaemon.start()
  console.log('[tianji] code worker enabled:', JSON.stringify({ repoDir: workerConfig.repoDir, stateDir: workerConfig.stateDir, maxCodex: workerConfig.maxCodex }))
}

async function pair() {
  try {
    const res = await fetch(`${HTTP_BASE}/api/pair/init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: DEVICE_NAME, platform: `${process.platform}-${process.arch}` }),
    })
    const j = await res.json()
    if (!j.ok) throw new Error(j.error?.message || j.error || 'PAIR_INIT_FAILED')
    const data = j.data || j
    console.log('')
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
    console.log(`  Tianji 配对码：${data.code}`)
    console.log('  请在已登录的控制端执行：')
    console.log(`    node packages/tianquan/cli.mjs pair ${data.code}`)
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
    console.log('')
    const deadline = Date.now() + (data.expiresInSec || 300) * 1000
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000))
      const st = await (await fetch(`${HTTP_BASE}/api/pair/status?pairId=${encodeURIComponent(data.pairId)}`)).json()
      const status = st.data || st
      if (status.status === 'approved') {
        device = { deviceId: status.deviceId, token: status.deviceToken, name: DEVICE_NAME, pairedAt: new Date().toISOString() }
        saveDevice(device)
        console.log('[tianji] 配对成功，设备 ID：', status.deviceId)
        return true
      }
      if (status.status === 'expired' || status.status === 'consumed') break
    }
    console.log('[tianji] 配对码超时或失效，请重启 Tianji 重试')
    return false
  } catch (err) {
    console.log('[tianji] 配对失败：', err.message)
    return false
  }
}

function connect() {
  if (connecting) return
  connecting = true
  const socket = new WebSocket(URL)
  ws = socket
  let authed = false
  let closed = false
  // 所有发送/关闭都绑定本次连接：重连后旧连接的迟到回调不能作用到新连接上
  const sendOn = (obj) => {
    if (socket.readyState !== 1) return
    try { socket.send(JSON.stringify(obj)) } catch {}
  }

  socket.addEventListener('open', () => {
    console.log('[tianji] connected to', URL)
    sendOn({ type: 'auth', token: device.token })
    setTimeout(() => {
      if (!authed && !closed) {
        console.log('[tianji] 认证超时')
        try { socket.close() } catch {}
      }
    }, 10000)
  })

  socket.addEventListener('message', async (ev) => {
    let msg
    try { msg = JSON.parse(ev.data) } catch { return }

    if (msg.type === 'auth_error') {
      console.log('[tianji] 认证失败：', msg.error, '—— 需要重新配对')
      clearDevice()
      connecting = false
      try { socket.close() } catch {}
      start()
      return
    }

    if (msg.type === 'auth_ok') {
      authed = true
      sendOn({
        type: 'hello',
        deviceId: device.deviceId,
        name: DEVICE_NAME,
        caps: codeDaemon ? CAPS : CAPS.filter((c) => c !== 'code.v1'),
        platform: `${process.platform}-${process.arch}`,
        workspaceId: WORKSPACE_ID,
        workspaceName: WORKSPACE_NAME,
        protocol: PROTOCOL_VERSION,
      })
      return
    }

    if (msg.type === 'hello_ack') {
      console.log('[tianji] registered as', msg.deviceId, 'protocol=', msg.protocol)
      try { codeDaemon?.onConnected() } catch (err) { console.log('[tianji] code daemon onConnected error:', err.message) }
      return
    }

    if (msg.type === 'heartbeat_ack') return

    if (typeof msg.type === 'string' && msg.type.startsWith('code.')) {
      if (codeDaemon) codeDaemon.handleMessage(msg)
      return
    }

    if (msg.type === 'call') {
      const { callId, tool } = msg
      try {
        const data = await tools.handleTool(msg)
        sendOn({ type: 'result', callId, ok: true, data })
      } catch (err) {
        sendOn({ type: 'result', callId, ok: false, error: err.message })
      }
      return
    }

    if (msg.type === 'exec.start') {
      execs.start(msg, sendOn)
      return
    }

    if (msg.type === 'exec.write' || msg.type === 'exec.cancel' || msg.type === 'exec.status') {
      execs.control(msg, sendOn)
    }
  })

  socket.addEventListener('close', () => {
    closed = true
    if (ws !== socket) return
    ws = null
    connecting = false
    authed = false
    execs.killAll()
    if (closedByUser) return
    console.log('[tianji] connection closed, retrying in 2s')
    setTimeout(start, 2000)
  })

  socket.addEventListener('error', () => {})
}

const heartbeat = setInterval(() => {
  if (ws && ws.readyState === 1) send({ type: 'heartbeat', ts: Date.now() })
}, 10000)

async function start() {
  if (closedByUser) return
  if (!device?.token) {
    const ok = await pair()
    if (!ok) {
      if (!closedByUser) {
        console.log('[tianji] 3 秒后重试配对（云端可能尚未就绪）')
        setTimeout(start, 3000)
      }
      return
    }
  }
  connect()
}

process.on('SIGINT', () => {
  closedByUser = true
  try { codeDaemon?.stop() } catch {}
  clearInterval(heartbeat)
  execs.killAll()
  try { ws?.close() } catch {}
  process.exit(0)
})

if (process.env.POLARIS_DEVICE_RESET === '1') clearDevice()
start()

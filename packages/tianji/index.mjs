/**
 * Tianji（PC 执行器，初步构建：认证 + 配对）
 *
 * 首次运行：向云端申请配对码 → 等待控制端批准 → 保存设备令牌
 * 之后：WSS 连接 → auth → hello → 心跳 → 收 call / exec
 *
 * 环境变量：
 *   POLARIS_URL           ws://127.0.0.1:17780/ws/device
 *   POLARIS_HTTP          http://127.0.0.1:17780（默认由 URL 推导）
 *   POLARIS_DEVICE_FILE   ~/.polaris/device.json
 *   TIANJI_WORKSPACE      工作区根目录（默认 cwd）
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { PROTOCOL_VERSION } from '../shared/protocol.mjs'

const URL = process.env.POLARIS_URL || 'ws://127.0.0.1:17780/ws/device'
const HTTP_BASE = process.env.POLARIS_HTTP || URL.replace(/^ws/, 'http').replace(/\/ws\/device.*$/, '')
const DEVICE_NAME = process.env.DEVICE_NAME || 'Tianji (PC)'
const DEVICE_FILE = process.env.POLARIS_DEVICE_FILE || path.join(os.homedir(), '.polaris', 'device.json')
const WORKSPACE = path.resolve(process.env.TIANJI_WORKSPACE || process.cwd())
const CAPS = ['echo', 'sys.info', 'fs.list', 'fs.read', 'fs.write', 'exec']

const MAX_READ_BYTES = 256 * 1024
const MAX_OUTPUT_BYTES = 1024 * 1024
const MAX_LIST_ENTRIES = 500

let ws = null
let closedByUser = false
let device = loadDevice()
let connecting = false
const execs = new Map() // execId -> { child, startedAt, bytes, timedOut, cancelled, timeoutTimer }

function loadDevice() {
  try {
    return JSON.parse(fs.readFileSync(DEVICE_FILE, 'utf8'))
  } catch {
    return null
  }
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

function safePath(p) {
  const abs = path.resolve(WORKSPACE, p || '.')
  const rel = path.relative(WORKSPACE, abs)
  if (rel === '') return abs
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('PATH_OUTSIDE_WORKSPACE')
  return abs
}

function hashOf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function killTree(child) {
  if (!child || child.exitCode !== null) return
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }) } catch {}
  } else {
    try { child.kill('SIGKILL') } catch {}
  }
}

function killAllExecs() {
  for (const s of execs.values()) {
    clearTimeout(s.timeoutTimer)
    killTree(s.child)
  }
  execs.clear()
}

function listDir(args) {
  const abs = safePath(args.path || '.')
  const entries = fs.readdirSync(abs, { withFileTypes: true }).slice(0, MAX_LIST_ENTRIES)
  return {
    path: path.relative(WORKSPACE, abs) || '.',
    entries: entries.map((e) => {
      const full = path.join(abs, e.name)
      let size = null
      try { size = fs.statSync(full).size } catch {}
      return { name: e.name, type: e.isDirectory() ? 'dir' : 'file', size }
    }),
  }
}

function readFile(args) {
  const abs = safePath(args.path)
  const buf = fs.readFileSync(abs)
  if (buf.length > MAX_READ_BYTES) {
    throw new Error(`FILE_TOO_LARGE（${buf.length} bytes > ${MAX_READ_BYTES}）`)
  }
  return { path: path.relative(WORKSPACE, abs), size: buf.length, hash: hashOf(buf), content: buf.toString('utf8') }
}

function writeFile(args) {
  const abs = safePath(args.path)
  const content = String(args.content ?? '')
  const buf = Buffer.from(content, 'utf8')
  if (args.expectedHash) {
    let currentHash = null
    try { currentHash = hashOf(fs.readFileSync(abs)) } catch {}
    if (currentHash !== args.expectedHash) {
      throw new Error(`HASH_CONFLICT（当前: ${currentHash || '不存在'}）`)
    }
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, buf)
  return { path: path.relative(WORKSPACE, abs), bytes: buf.length, hash: hashOf(buf) }
}

function handleTool(msg) {
  const { callId, tool, args = {} } = msg
  try {
    let data
    if (tool === 'echo') data = { echo: args }
    else if (tool === 'sys.info') {
      data = {
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        pid: process.pid,
        hostname: os.hostname(),
        uptimeSec: Math.round(os.uptime()),
        workspace: WORKSPACE,
      }
    } else if (tool === 'fs.list') data = listDir(args)
    else if (tool === 'fs.read') data = readFile(args)
    else if (tool === 'fs.write') data = writeFile(args)
    else throw new Error('UNKNOWN_TOOL')
    send({ type: 'result', callId, ok: true, data })
  } catch (err) {
    send({ type: 'result', callId, ok: false, error: err.message })
  }
}

function handleExecStart(msg) {
  const { execId, cmd, cwd, timeoutMs } = msg
  if (!execId || !cmd) {
    send({ type: 'exec.exit', execId, error: 'BAD_EXEC_START' })
    return
  }
  let workdir
  try { workdir = safePath(cwd || '.') } catch (err) {
    send({ type: 'exec.exit', execId, error: err.message })
    return
  }

  const timeout = Math.min(Number(timeoutMs) || 120000, 30 * 60 * 1000)
  const session = { child: null, startedAt: Date.now(), bytes: 0, timedOut: false, cancelled: false, timeoutTimer: null }
  execs.set(execId, session)

  const child = spawn(cmd, { shell: true, cwd: workdir, env: process.env, windowsHide: true })
  session.child = child

  session.timeoutTimer = setTimeout(() => {
    session.timedOut = true
    killTree(child)
  }, timeout)

  child.stdout.on('data', (chunk) => {
    if (session.bytes >= MAX_OUTPUT_BYTES) return
    session.bytes += chunk.length
    send({ type: 'exec.stdout', execId, data: chunk.toString('utf8') })
  })
  child.stderr.on('data', (chunk) => {
    if (session.bytes >= MAX_OUTPUT_BYTES) return
    session.bytes += chunk.length
    send({ type: 'exec.stderr', execId, data: chunk.toString('utf8') })
  })

  child.on('error', (err) => {
    clearTimeout(session.timeoutTimer)
    execs.delete(execId)
    send({ type: 'exec.exit', execId, error: err.message })
  })

  child.on('close', (code, signal) => {
    clearTimeout(session.timeoutTimer)
    execs.delete(execId)
    send({ type: 'exec.exit', execId, code, signal, timedOut: session.timedOut, cancelled: session.cancelled, bytes: session.bytes })
  })

  send({ type: 'exec.started', execId, pid: child.pid, workspace: WORKSPACE })
}

function handleExecControl(msg) {
  const session = execs.get(msg.execId)
  if (!session) {
    if (msg.type === 'exec.status') {
      send({ type: 'exec.status', execId: msg.execId, running: false, error: 'NOT_FOUND' })
    }
    return
  }
  if (msg.type === 'exec.write') {
    try { session.child.stdin.write(String(msg.data ?? '')) } catch {}
    return
  }
  if (msg.type === 'exec.cancel') {
    session.cancelled = true
    killTree(session.child)
    return
  }
  if (msg.type === 'exec.status') {
    send({ type: 'exec.status', execId: msg.execId, running: true, pid: session.child.pid, startedAt: session.startedAt, bytes: session.bytes })
  }
}

// ---- 配对 ----
async function pair() {
  try {
    const res = await fetch(`${HTTP_BASE}/api/pair/init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: DEVICE_NAME, platform: `${process.platform}-${process.arch}` }),
    })
    const j = await res.json()
    if (!j.ok) throw new Error(j.error || 'PAIR_INIT_FAILED')
    console.log('')
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
    console.log(`  Tianji 配对码：${j.code}`)
    console.log(`  请在已登录的控制端执行：`)
    console.log(`    node packages/tianquan/cli.mjs pair ${j.code}`)
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
    console.log('')
    const deadline = Date.now() + (j.expiresInSec || 300) * 1000
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000))
      const st = await (await fetch(`${HTTP_BASE}/api/pair/status?pairId=${encodeURIComponent(j.pairId)}`)).json()
      if (st.status === 'approved') {
        device = { deviceId: st.deviceId, token: st.deviceToken, name: DEVICE_NAME, pairedAt: new Date().toISOString() }
        saveDevice(device)
        console.log('[tianji] 配对成功，设备 ID：', st.deviceId)
        return true
      }
      if (st.status === 'expired' || st.status === 'consumed') break
    }
    console.log('[tianji] 配对码超时或失效，请重启 Tianji 重试')
    return false
  } catch (err) {
    console.log('[tianji] 配对失败：', err.message)
    return false
  }
}

// ---- 连接 ----
function connect() {
  if (connecting) return
  connecting = true
  ws = new WebSocket(URL)
  let authed = false

  ws.addEventListener('open', () => {
    console.log('[tianji] connected to', URL)
    send({ type: 'auth', token: device.token })
    setTimeout(() => {
      if (!authed) {
        console.log('[tianji] 认证超时')
        try { ws.close() } catch {}
      }
    }, 10000)
  })

  ws.addEventListener('message', (ev) => {
    let msg
    try { msg = JSON.parse(ev.data) } catch { return }

    if (msg.type === 'auth_error') {
      console.log('[tianji] 认证失败：', msg.error, '—— 需要重新配对')
      clearDevice()
      connecting = false
      try { ws.close() } catch {}
      start()
      return
    }

    if (msg.type === 'auth_ok') {
      authed = true
      send({ type: 'hello', deviceId: device.deviceId, name: DEVICE_NAME, caps: CAPS, protocol: PROTOCOL_VERSION })
      return
    }

    if (msg.type === 'hello_ack') {
      console.log('[tianji] registered as', msg.deviceId, 'protocol=', msg.protocol)
    } else if (msg.type === 'call') {
      console.log('[tianji] call', msg.tool, 'callId=', msg.callId)
      handleTool(msg)
    } else if (msg.type === 'exec.start') {
      console.log('[tianji] exec.start', msg.execId, JSON.stringify(msg.cmd))
      handleExecStart(msg)
    } else if (msg.type === 'exec.write' || msg.type === 'exec.cancel' || msg.type === 'exec.status') {
      handleExecControl(msg)
    }
  })

  ws.addEventListener('close', () => {
    connecting = false
    authed = false
    killAllExecs()
    if (closedByUser) return
    console.log('[tianji] connection closed, retrying in 2s')
    setTimeout(start, 2000)
  })

  ws.addEventListener('error', () => {})
}

const heartbeat = setInterval(() => {
  if (ws && ws.readyState === 1) send({ type: 'heartbeat', ts: Date.now() })
}, 10000)

async function start() {
  if (closedByUser) return
  if (!device?.token) {
    const ok = await pair()
    if (!ok) return
  }
  connect()
}

process.on('SIGINT', () => {
  closedByUser = true
  clearInterval(heartbeat)
  killAllExecs()
  try { ws?.close() } catch {}
  process.exit(0)
})

if (process.env.POLARIS_DEVICE_RESET === '1') clearDevice()
start()

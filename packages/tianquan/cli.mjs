/**
 * Tianquan（手机控制器，初步构建：登录 + 配对 + 指令）
 *
 * 账号：
 *   node packages/tianquan/cli.mjs setup <user> <pass>   首次初始化 owner（仅本机）
 *   node packages/tianquan/cli.mjs login <user> <pass>
 *   node packages/tianquan/cli.mjs logout
 *   node packages/tianquan/cli.mjs me
 *
 * 配对：
 *   node packages/tianquan/cli.mjs pair <配对码>
 *   node packages/tianquan/cli.mjs devices
 *
 * 工具/执行（需登录）：
 *   list / echo / sys.info / fs.list / fs.read / fs.write
 *   exec [--cancel-after ms] [--timeout ms] "<命令>"
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { PROTOCOL_VERSION } from '../shared/protocol.mjs'

const URL = process.env.POLARIS_URL || 'ws://127.0.0.1:17780/ws/client'
const HTTP_BASE = process.env.POLARIS_HTTP || URL.replace(/^ws/, 'http').replace(/\/ws\/client.*$/, '')
const USER_FILE = process.env.POLARIS_USER_FILE || path.join(os.homedir(), '.polaris', 'user.json')

const argv = process.argv.slice(2)

function loadUser() {
  try { return JSON.parse(fs.readFileSync(USER_FILE, 'utf8')) } catch { return null }
}
function saveUser(u) {
  fs.mkdirSync(path.dirname(USER_FILE), { recursive: true })
  fs.writeFileSync(USER_FILE, JSON.stringify(u, null, 2), { mode: 0o600 })
}
function clearUser() {
  try { fs.rmSync(USER_FILE, { force: true }) } catch {}
}

async function api(pathname, { method = 'GET', body, auth = true } = {}) {
  const headers = {}
  if (body) headers['content-type'] = 'application/json'
  if (auth) {
    const u = loadUser()
    if (!u?.token) throw new Error('未登录：先执行 login <user> <pass>')
    headers['authorization'] = 'Bearer ' + u.token
  }
  const res = await fetch(`${HTTP_BASE}${pathname}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => ({}))
  return { status: res.status, json }
}

function errText(json) {
  return json?.error?.message || json?.error || 'unknown'
}

function parseToolArgs(tool, rest) {
  if (tool === 'fs.read') return { path: rest[0] || '.' }
  if (tool === 'fs.write') {
    let expect = null
    const r = [...rest]
    if (r[0] === '--expect') { expect = r[1]; r.splice(0, 2) }
    return { path: r[0] || 'untitled.txt', content: r.slice(1).join(' '), ...(expect ? { expectedHash: expect } : {}) }
  }
  if (tool === 'fs.list') return { path: rest[0] || '.' }
  if (tool === 'echo') return { text: rest.join(' ') || 'hello' }
  return {}
}

function requireLogin() {
  const u = loadUser()
  if (!u?.token) {
    console.error('未登录：先执行 node packages/tianquan/cli.mjs login <user> <pass>')
    process.exit(1)
  }
  return u
}

// ---- HTTP 命令 ----
async function cmdSetup(username, password) {
  if (!username || !password) {
    console.error('用法: cli.mjs setup <user> <pass>')
    process.exit(1)
  }
  const { json } = await api('/api/setup', { method: 'POST', body: { username, password }, auth: false })
  if (!json.ok) {
    console.error('初始化失败：', errText(json))
    process.exit(2)
  }
  saveUser({ token: json.data.token, user: json.data.user })
  console.log('初始化完成喵，已保存登录令牌。')
}

async function cmdLogin(username, password) {
  if (!username || !password) {
    console.error('用法: cli.mjs login <user> <pass>')
    process.exit(1)
  }
  const { json } = await api('/api/login', { method: 'POST', body: { username, password }, auth: false })
  if (!json.ok) {
    console.error('登录失败：', errText(json))
    process.exit(2)
  }
  saveUser({ token: json.data.token, user: json.data.user })
  console.log('登录成功喵。')
}

async function cmdLogout() {
  try { await api('/api/logout', { method: 'POST' }) } catch {}
  clearUser()
  console.log('已退出登录喵。')
}

async function cmdMe() {
  const { json } = await api('/api/me')
  if (!json.ok) {
    console.error('未登录或令牌失效：', errText(json))
    process.exit(2)
  }
  console.log('当前用户：', json.data.user.username, '(' + json.data.user.role + ')')
}

async function cmdPair(code) {
  if (!code) {
    console.error('用法: cli.mjs pair <配对码>')
    process.exit(1)
  }
  const { json } = await api('/api/pair/claim', { method: 'POST', body: { code: code.toUpperCase() } })
  if (!json.ok) {
    console.error('配对失败：', errText(json))
    process.exit(2)
  }
  console.log('配对成功喵！设备：', json.data.deviceName, 'ID：', json.data.deviceId)
}

async function cmdDevices() {
  const { json } = await api('/api/devices')
  if (!json.ok) {
    console.error('获取设备失败：', errText(json))
    process.exit(2)
  }
  const devices = json.data.devices || []
  if (!devices.length) {
    console.log('还没有配对的设备喵。')
    return
  }
  console.log('设备列表：')
  for (const d of devices) console.log(`  - ${d.id} (${d.name}) online=${!!d.online} paired=${d.pairedAt || '-'} lastSeen=${d.lastSeen || '-'}`)
}

// ---- WS 命令 ----
function wsConnect(token, { onAuthed, onMessage }) {
  const ws = new WebSocket(URL)
  let authed = false
  ws.addEventListener('error', (err) => {
    console.error('WS error:', err.message || err)
    process.exit(1)
  })
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'auth', token }))
  })
  ws.addEventListener('message', (ev) => {
    let msg
    try { msg = JSON.parse(ev.data) } catch { return }
    if (msg.type === 'auth_error') {
      console.error('认证失败：', msg.error, '（请重新 login）')
      process.exit(3)
    }
    if (msg.type === 'auth_ok') {
      authed = true
      ws.send(JSON.stringify({ type: 'client_hello', clientId: 'tianquan-cli', protocol: PROTOCOL_VERSION }))
      onAuthed(ws)
      return
    }
    onMessage(ws, msg)
  })
  return ws
}

function toolMain(tool, rest) {
  const user = requireLogin()
  const callId = crypto.randomUUID()
  let printedDevices = false
  const ws = wsConnect(user.token, {
    onAuthed: (sock) => {
      setTimeout(() => {
        if (tool === 'list') sock.send(JSON.stringify({ type: 'list_devices' }))
        else {
          const args = parseToolArgs(tool, rest)
          console.log(`[tianquan] -> ${tool}`, JSON.stringify(args))
          sock.send(JSON.stringify({ type: 'command', callId, tool, args }))
        }
      }, 100)
    },
    onMessage: (sock, msg) => {
      if (msg.type === 'device_list') {
        if (!printedDevices) {
          printedDevices = true
          if (msg.devices.length === 0) console.log('设备：无')
          else {
            console.log('设备：')
            for (const d of msg.devices) console.log(`  - ${d.id} (${d.name}) caps=${d.caps.join(',')}`)
          }
        }
        if (tool === 'list') process.exit(0)
        return
      }
      if (msg.type === 'command_result' && msg.callId === callId) {
        console.log('RESULT:', JSON.stringify(msg, null, 2))
        process.exit(msg.ok ? 0 : 2)
      }
    },
  })

  setTimeout(() => {
    console.log('RESULT: TIMEOUT')
    try { ws.close() } catch {}
    process.exit(1)
  }, 20000)
}

function execMain(cancelAfter, cmd, timeoutMs = 120000) {
  const user = requireLogin()
  let execId = null
  let exitCode = 0

  const ws = wsConnect(user.token, {
    onAuthed: (sock) => {
      setTimeout(() => {
        console.log(`[tianquan] exec.start ${JSON.stringify(cmd)}`)
        sock.send(JSON.stringify({ type: 'exec.start', cmd, cwd: '.', timeoutMs }))
      }, 100)
    },
    onMessage: (sock, msg) => {
      if (msg.type === 'exec.started') {
        execId = msg.execId
        console.log(`[exec] started pid=${msg.pid} execId=${msg.execId}`)
        if (cancelAfter > 0) {
          setTimeout(() => {
            console.log('[exec] sending cancel...')
            sock.send(JSON.stringify({ type: 'exec.cancel', execId }))
          }, cancelAfter)
        }
        return
      }
      if (msg.type === 'exec.stdout') return void process.stdout.write(msg.data)
      if (msg.type === 'exec.stderr') return void process.stderr.write(msg.data)
      if (msg.type === 'exec.exit') {
        console.log(`\n[exec] exit code=${msg.code} signal=${msg.signal ?? '-'} cancelled=${!!msg.cancelled} timedOut=${!!msg.timedOut} bytes=${msg.bytes ?? '-'}${msg.error ? ' error=' + msg.error : ''}`)
        process.exit(msg.error ? 1 : (msg.code ?? 0))
      }
    },
  })

  setTimeout(() => {
    console.log('EXEC: TIMEOUT（客户端）')
    try { ws.close() } catch {}
    process.exit(1)
  }, 180000)
}

function chatMain(text) {
  const user = requireLogin()
  let finished = false
  const ws = wsConnect(user.token, {
    onAuthed: (sock) => {
      const requestId = crypto.randomUUID()
      const messageId = crypto.randomUUID()
      sock.send(JSON.stringify({
        type: 'chat.send',
        requestId,
        messageId,
        text,
      }))
    },
    onMessage: (_sock, msg) => {
      if (msg.type === 'turn.started') {
        console.log('[turn] started')
        return
      }
      if (msg.type === 'text.delta') {
        process.stdout.write(msg.text)
        return
      }
      if (msg.type === 'tool.call') {
        console.log(`\n[tool] ${msg.name} ${JSON.stringify(msg.args || {})}`)
        return
      }
      if (msg.type === 'tool.result') {
        console.log(`[tool] ${msg.ok ? 'ok' : 'failed'} ${msg.summary || msg.error?.message || ''}`)
        return
      }
      if (msg.type === 'turn.finished') {
        finished = true
        console.log(`\n[done] tools=${msg.toolCalls || 0} elapsed=${msg.elapsedMs || 0}ms`)
        process.exit(0)
      }
      if (msg.type === 'turn.failed') {
        finished = true
        console.error(`\n[failed] ${msg.error?.code}: ${msg.error?.message}`)
        process.exit(2)
      }
    },
  })

  setTimeout(() => {
    if (finished) return
    console.error('\n[chat] 客户端超时')
    try { ws.close() } catch {}
    process.exit(1)
  }, 300000)
}

async function historyMain(limit = 20) {
  const { json } = await api(`/api/session/history?limit=${encodeURIComponent(limit)}`)
  if (!json.ok) {
    console.error('读取历史失败：', errText(json))
    process.exit(2)
  }
  for (const m of json.data.messages || []) {
    const who = m.type === 'user' ? '你' : m.type === 'assistant' ? 'Polaris' : m.type
    console.log(`#${m.seq} [${who}] ${String(m.text || '').slice(0, 500)}`)
  }
}

async function memoryMain(sub, rest) {
  if (sub === 'add') {
    const type = rest[0] || 'fact'
    const content = rest.slice(1).join(' ')
    if (!content) {
      console.error('用法: cli.mjs memory add <type> <content>')
      process.exit(1)
    }
    const { json } = await api('/api/memory', { method: 'POST', body: { type, content } })
    if (!json.ok) {
      console.error('写入失败：', errText(json))
      process.exit(2)
    }
    console.log('已写入记忆：', json.data.id)
    return
  }
  const { json } = await api('/api/memory')
  if (!json.ok) {
    console.error('读取记忆失败：', errText(json))
    process.exit(2)
  }
  for (const m of json.data.items || []) console.log(`- [${m.type}] ${m.content}`)
}

// ---- 分发 ----
const [cmd, ...rest] = argv
switch (cmd) {
  case 'setup': await cmdSetup(rest[0], rest[1]); break
  case 'login': await cmdLogin(rest[0], rest[1]); break
  case 'logout': await cmdLogout(); break
  case 'me': await cmdMe(); break
  case 'pair': await cmdPair(rest[0]); break
  case 'devices': await cmdDevices(); break
  case 'chat': {
    const text = rest.join(' ')
    if (!text) {
      console.error('用法: cli.mjs chat "<消息>"')
      process.exit(1)
    }
    chatMain(text)
    break
  }
  case 'history': await historyMain(Number(rest[0]) || 20); break
  case 'memory': await memoryMain(rest[0], rest.slice(1)); break
  case 'exec': {
    let cancelAfter = 0
    let timeoutMs = 120000
    const r = [...rest]
    if (r[0] === '--cancel-after') { cancelAfter = Number(r[1]) || 0; r.splice(0, 2) }
    if (r[0] === '--timeout') { timeoutMs = Number(r[1]) || 120000; r.splice(0, 2) }
    const command = r.join(' ')
    if (!command) {
      console.error('用法: cli.mjs exec [--cancel-after ms] [--timeout ms] "<命令>"')
      process.exit(1)
    }
    execMain(cancelAfter, command, timeoutMs)
    break
  }
  default: {
    const [tool = 'list', ...toolRest] = argv
    toolMain(tool, toolRest)
  }
}

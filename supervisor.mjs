/**
 * Polaris 不可变核心（原型）
 *
 * 职责只有两件事：
 *   1. 保命：拉起 service 子进程，崩溃重启（退避 + 崩溃循环熔断）
 *   2. 变更：deploy / rollback / restart，带健康检查与自动回滚
 *
 * 不包含任何业务逻辑。业务在 service/ 里，可被自进化修改。
 */
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { computeTreeHash } from './core/release.mjs'
import { fetchArtifactRelease, fetchGitRelease } from './core/deploy-source.mjs'

const ROOT = import.meta.dirname
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'polaris.config.json'), 'utf8'))
const HOST = CONFIG.server.host || '127.0.0.1'
const PORT = Number(CONFIG.server.port || 17780)
const CONTROL_PORT = Number(CONFIG.server.controlPort || 17781)
const DATA = path.join(ROOT, CONFIG.paths.dataDir || 'data')
const RELEASES = path.join(ROOT, CONFIG.paths.releasesDir || 'releases')
const LOGS = path.join(ROOT, CONFIG.paths.logsDir || 'logs')
const CONTROL_SOCKET = controlSocketPath()

for (const dir of [DATA, RELEASES, LOGS]) fs.mkdirSync(dir, { recursive: true })

const STATE_FILE = path.join(DATA, 'state.json')
const EVENTS_FILE = path.join(DATA, 'events.jsonl')
const SUPERVISOR_LOG = path.join(LOGS, 'supervisor.log')
const SERVICE_LOG = path.join(LOGS, 'service.log')

let state = loadState()
let child = null
let stopping = false
let halted = false
let restartTimes = []
let serviceSocket = null
let serviceInfo = null
let serviceSeq = 0
const servicePending = new Map()

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  } catch {
    return { current: '.', previous: null }
  }
}
function saveState() {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
}
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}\n`
  fs.appendFileSync(SUPERVISOR_LOG, line)
  process.stdout.write(line)
}
function event(type, detail = {}) {
  fs.appendFileSync(EVENTS_FILE, JSON.stringify({ ts: new Date().toISOString(), type, ...detail }) + '\n')
}

function releasePath(rel) {
  return path.resolve(ROOT, rel || '.')
}

/** 部署前静态检查：语法/配置/入口。失败拒绝切换。 */
function runPreflight(target = ROOT) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'core', 'preflight.mjs'), '--root', target], {
      cwd: ROOT,
      stdio: 'pipe',
      timeout: 120000,
    })
    return { ok: true, text: out.toString().trim() }
  } catch (err) {
    const text = [err.stdout, err.stderr, err.message].filter(Boolean).join('\n').trim().slice(0, 3000)
    return { ok: false, text }
  }
}

function healthCheck(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port: PORT, path: '/health', timeout: timeoutMs }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
      res.on('end', () => {
        try {
          resolve({ ok: res.statusCode === 200, body: JSON.parse(body) })
        } catch {
          resolve({ ok: false, body })
        }
      })
    })
    req.on('timeout', () => { req.destroy(); resolve({ ok: false }) })
    req.on('error', () => resolve({ ok: false }))
  })
}

function startChild() {
  const cwd = releasePath(state.current)
  const entry = path.join(cwd, 'service', 'index.mjs')
  if (!fs.existsSync(entry)) {
    log('[supervisor] service entry missing:', entry)
    event('child_missing', { release: state.current })
    halted = true
    return
  }
  const fd = fs.openSync(SERVICE_LOG, 'a')
  child = spawn(process.execPath, [entry], {
    cwd,
    env: {
      ...process.env,
      HOST,
      PORT: String(PORT),
      // 配置/数据固定在稳定根目录，不随 release 目录变化
      POLARIS_CONFIG: process.env.POLARIS_CONFIG || path.join(ROOT, 'polaris.config.json'),
      POLARIS_CONTROL_SOCKET: CONTROL_SOCKET,
    },
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  })
  event('child_start', { release: state.current, pid: child.pid })
  log('[supervisor] started child pid=' + child.pid, 'release=' + state.current)

  child.on('exit', (code, signal) => {
    log('[supervisor] child exited', `code=${code}`, `signal=${signal}`)
    event('child_exit', { code, signal, pid: child?.pid })
    child = null
    if (stopping || halted) return
    const now = Date.now()
    restartTimes = restartTimes.filter((t) => now - t < 10 * 60 * 1000)
    restartTimes.push(now)
    if (restartTimes.length >= 5) {
      halted = true
      event('halted', { reason: 'crash_loop' })
      log('[supervisor] crash loop detected, auto-restart halted')
      return
    }
    const delay = [1000, 2000, 5000, 10000, 30000, 60000][Math.min(restartTimes.length - 1, 5)]
    log('[supervisor] restarting in', delay, 'ms')
    setTimeout(() => {
      if (!stopping && !halted) startChild()
    }, delay).unref()
  })
}

function waitChildExit(timeoutMs) {
  return new Promise((resolve) => {
    if (!child) return resolve(true)
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    child.once('exit', () => finish(true))
    setTimeout(() => finish(false), timeoutMs).unref()
  })
}

async function stopChild({ drain = true } = {}) {
  if (!child) return
  if (drain) await drainService()
  stopping = true
  try { child.kill('SIGTERM') } catch {}
  const exited = await waitChildExit(5000)
  if (!exited && child) {
    try { child.kill('SIGKILL') } catch {}
    await waitChildExit(1500)
  }
  stopping = false
}

async function waitHealthy(ms = 30000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const h = await healthCheck()
    if (h.ok) return h
    await sleep(500)
  }
  return { ok: false }
}

async function restart() {
  halted = false
  restartTimes = []
  await stopChild()
  startChild()
  const h = await waitHealthy()
  event('restart', { healthy: h.ok, release: state.current })
  return h
}

async function deploy(dir) {
  const src = path.resolve(ROOT, dir)
  if (!fs.existsSync(path.join(src, 'service', 'index.mjs'))) {
    throw new Error('不是有效 release：缺少 service/index.mjs')
  }
  const manifestFile = path.join(src, 'manifest.json')
  if (fs.existsSync(manifestFile)) {
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
    if (manifest.component && manifest.component !== 'service') {
      throw new Error(`release component 不匹配：${manifest.component}`)
    }
    if (manifest.treeHash) {
      const actual = computeTreeHash(src).hash
      if (actual !== manifest.treeHash) {
        event('deploy_manifest_mismatch', { dir, expected: manifest.treeHash, actual })
        throw new Error('release 哈希与 manifest 不一致，拒绝部署')
      }
    }
  }

  const check = runPreflight(src)
  if (!check.ok) {
    event('deploy_preflight_failed', { dir })
    throw new Error('预检失败，拒绝部署：\n' + check.text)
  }
  const id = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const dest = path.join(RELEASES, id)
  fs.cpSync(src, dest, { recursive: true })

  // 依赖目录不随 release 复制（SDK 体积大），用共享 node_modules 链接。
  const sharedModules = path.join(ROOT, 'node_modules')
  const linkPath = path.join(dest, 'node_modules')
  if (!fs.existsSync(linkPath) && fs.existsSync(sharedModules)) {
    try {
      fs.symlinkSync(sharedModules, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (err) {
      throw new Error('无法链接共享 node_modules：' + err.message)
    }
  }
  const prev = state.current
  state.previous = prev
  state.current = path.relative(ROOT, dest)
  saveState()
  event('deploy_begin', { from: prev, to: state.current })
  log('[supervisor] deploy', prev, '->', state.current)

  const h = await restart()
  if (!h.ok) {
    state.current = prev
    state.previous = null
    saveState()
    const h2 = await restart()
    event('deploy_rollback', { restored: prev, healthy: h2.ok })
    log('[supervisor] deploy failed, rolled back to', prev, 'healthy=' + h2.ok)
    throw new Error('健康检查失败，已回滚到 ' + prev)
  }
  event('deploy_ok', { release: state.current })
  pruneReleases()
  return { current: state.current, health: h }
}

/** 清理旧 release：保留 current、previous 以及最近 deploy.keepReleases 个 */
function pruneReleases() {
  const keepN = Math.max(1, Number(CONFIG.deploy?.keepReleases) || 3)
  let entries = []
  try {
    entries = fs.readdirSync(RELEASES, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}$/.test(e.name))
      .map((e) => e.name)
      .sort()
      .reverse()
  } catch {
    return
  }
  const protectedPaths = new Set([state.current, state.previous].filter(Boolean).map((rel) => path.resolve(ROOT, rel)))
  const protectedCount = entries.filter((name) => protectedPaths.has(path.join(RELEASES, name))).length
  let keepExtra = Math.max(0, keepN - protectedCount)
  for (const name of entries) {
    const full = path.join(RELEASES, name)
    if (protectedPaths.has(full)) continue
    if (keepExtra > 0) { keepExtra -= 1; continue }
    try {
      fs.rmSync(full, { recursive: true, force: true })
      event('release_pruned', { name })
    } catch {}
  }
}

/** 从 git 仓库拉取并部署（deploy.source = git）：git clone → build-release → deploy(dir) */
async function deployFromGit(params = {}) {
  const channel = params.channel || CONFIG.deploy?.channel || 'stable'
  const repo = params.repo || CONFIG.deploy?.repo || undefined
  event('deploy_git_begin', { ref: params.ref || null, channel, repo: repo || null })
  let job
  try {
    job = fetchGitRelease({
      repo,
      ref: params.ref,
      channel,
      root: ROOT,
      coreDir: path.join(ROOT, 'core'),
      log: (...args) => log('[supervisor]', ...args),
    })
    const result = await deploy(job.releaseDir)
    event('deploy_git_ok', { ref: job.ref, commit: job.commit, version: job.version })
    // 云端 src 只是 GitHub main 的镜像：部署成功后 fast-forward 到 origin/main，
    // 避免 PC 上的 PolarisSyncCloud 任务（reset --hard cloud/main）把 PC 新提交回滚。
    try {
      const src = path.join(ROOT, 'src')
      if (fs.existsSync(path.join(src, '.git'))) {
        const run = (args) => execFileSync('git', ['-C', src, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 }).trim()
        const branch = run(['rev-parse', '--abbrev-ref', 'HEAD'])
        const dirty = run(['status', '--porcelain'])
        if (branch === 'main' && !dirty) {
          run(['fetch', 'origin', '--prune'])
          run(['merge', '--ff-only', 'origin/main'])
          event('src_mirror_synced', { head: run(['rev-parse', '--short', 'HEAD']) })
        }
      }
    } catch (err) {
      log('[supervisor] src mirror sync skipped:', err?.message || err)
    }
    return { ...result, ref: job.ref, commit: job.commit, version: job.version }
  } catch (err) {
    event('deploy_git_failed', { error: String(err.message || err) })
    throw err
  } finally {
    try { job?.cleanup?.() } catch {}
  }
}

/** 下载 artifact（release .tar.gz）并部署（deploy.source = artifact） */
async function deployFromArtifact(params = {}) {
  if (!params.url) throw new Error('缺少 url')
  event('deploy_artifact_begin', { url: params.url, sha256: params.sha256 || null })
  let job
  try {
    job = fetchArtifactRelease({
      url: params.url,
      sha256: params.sha256 || '',
      log: (...args) => log('[supervisor]', ...args),
    })
    const result = await deploy(job.releaseDir)
    event('deploy_artifact_ok', { url: params.url, sha256: job.sha256 })
    return { ...result, sha256: job.sha256 }
  } catch (err) {
    event('deploy_artifact_failed', { error: String(err.message || err) })
    throw err
  } finally {
    try { job?.cleanup?.() } catch {}
  }
}

async function rollback() {
  const prev = state.previous
  if (!prev) throw new Error('没有可回滚的版本')
  const cur = state.current
  state.current = prev
  state.previous = cur
  saveState()
  const h = await restart()
  event('rollback', { to: prev, healthy: h.ok })
  log('[supervisor] rollback to', prev, 'healthy=' + h.ok)
  return { current: state.current, health: h }
}

async function status() {
  const h = await healthCheck()
  return {
    supervisorPid: process.pid,
    uptimeSec: Math.round(process.uptime()),
    current: state.current,
    previous: state.previous,
    childPid: child?.pid ?? null,
    halted,
    restartCount10m: restartTimes.length,
    health: h,
    serviceControl: serviceInfo
      ? { connected: true, pid: serviceInfo.pid, version: serviceInfo.version, activeRuns: serviceInfo.activeRuns ?? null }
      : { connected: false },
  }
}

function controlSocketPath() {
  if (CONFIG.server.controlSocket) return path.resolve(ROOT, CONFIG.server.controlSocket)
  if (process.platform === 'win32') {
    const name = CONFIG.instance?.name || 'polaris'
    return `\\\\.\\pipe\\${name}-control`
  }
  return path.join(DATA, 'control.sock')
}

async function handleControl(method, params = {}) {
  switch (method) {
    case 'status':
      return status()
    case 'restart':
      return { health: await restart() }
    case 'rollback':
      return rollback()
    case 'deploy':
      if (!params.dir) throw new Error('缺少 dir')
      return deploy(params.dir)
    case 'deployFromGit':
      return deployFromGit(params)
    case 'deployFromArtifact':
      return deployFromArtifact(params)
    case 'stop':
      setTimeout(async () => {
        await stopChild()
        cleanupSocket()
        event('supervisor_stop')
        process.exit(0)
      }, 100).unref()
      return { stopping: true }
    default:
      throw new Error('unknown_method')
  }
}

function requestService(method, params = {}, timeoutMs = 65000) {
  return new Promise((resolve, reject) => {
    if (!serviceSocket) return reject(new Error('SERVICE_NOT_CONNECTED'))
    const id = `svc_${++serviceSeq}`
    const timer = setTimeout(() => {
      servicePending.delete(id)
      reject(new Error('SERVICE_TIMEOUT'))
    }, timeoutMs)
    timer.unref?.()
    servicePending.set(id, { resolve, reject, timer })
    try {
      serviceSocket.write(JSON.stringify({ type: 'svc.request', id, method, params }) + '\n')
    } catch (err) {
      clearTimeout(timer)
      servicePending.delete(id)
      reject(err)
    }
  })
}

async function drainService() {
  if (!serviceSocket) return { drained: false, reason: 'NO_SERVICE_CONNECTION' }
  const deadlineMs = Number(CONFIG.deploy?.drainTimeoutMs || 60000)
  log('[supervisor] draining service, deadline=' + deadlineMs + 'ms')
  try {
    const result = await requestService('svc.drain', { deadlineMs, reason: 'deploy' }, deadlineMs + 5000)
    event('drain_result', result)
    log('[supervisor] drain result', JSON.stringify(result))
    return result
  } catch (err) {
    event('drain_failed', { error: err.message })
    log('[supervisor] drain failed:', err.message)
    return { drained: false, reason: err.message }
  }
}

// ---- 控制接口：本地 socket（首选）+ HTTP 127.0.0.1（兼容） ----
function readBody(req) {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}) } catch { resolve({}) }
    })
  })
}

const control = http.createServer(async (req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(obj))
  }
  const url = req.url || '/'
  try {
    if (req.method === 'GET' && url === '/status') return send(200, { ok: true, ...(await handleControl('status')) })
    if (req.method === 'POST' && url === '/restart') return send(200, { ok: true, ...(await handleControl('restart')) })
    if (req.method === 'POST' && url === '/rollback') return send(200, { ok: true, ...(await handleControl('rollback')) })
    if (req.method === 'POST' && url === '/deploy') {
      const body = await readBody(req)
      return send(200, { ok: true, ...(await handleControl('deploy', body)) })
    }
    if (req.method === 'POST' && url === '/deployFromGit') {
      const body = await readBody(req)
      return send(200, { ok: true, ...(await handleControl('deployFromGit', body)) })
    }
    if (req.method === 'POST' && url === '/deployFromArtifact') {
      const body = await readBody(req)
      return send(200, { ok: true, ...(await handleControl('deployFromArtifact', body)) })
    }
    if (req.method === 'POST' && url === '/stop') {
      const result = await handleControl('stop')
      return send(200, { ok: true, ...result })
    }
    send(404, { ok: false, error: 'not_found' })
  } catch (err) {
    send(500, { ok: false, error: err.message })
  }
})

// ---- 启动 ----
fs.writeFileSync(path.join(DATA, 'supervisor.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }, null, 2))
log('[supervisor] boot pid=' + process.pid, 'release=' + state.current)
event('supervisor_start', { pid: process.pid, release: state.current })

control.listen(CONTROL_PORT, '127.0.0.1', () => log('[supervisor] control on 127.0.0.1:' + CONTROL_PORT))
control.on('error', (err) => { log('[supervisor] control error:', err.message); process.exit(1) })

const controlSocket = net.createServer((socket) => {
  let buffer = ''
  let role = null
  const sendLine = (obj) => {
    try { socket.write(JSON.stringify(obj) + '\n') } catch {}
  }

  socket.on('data', async (chunk) => {
    buffer += chunk.toString('utf8')
    while (true) {
      const index = buffer.indexOf('\n')
      if (index < 0) break
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch {
        sendLine({ id: null, ok: false, error: 'bad_json' })
        continue
      }

      if (!role) {
        if (msg.type === 'svc.hello') {
          role = 'service'
          serviceSocket = socket
          serviceInfo = { ...msg, connectedAt: new Date().toISOString() }
          log('[supervisor] service control connected pid=' + (msg.pid || '?') + ' version=' + (msg.version || '?'))
          sendLine({ type: 'svc.hello_ack', protocol: 1 })
          continue
        }
        role = 'cli'
      }

      if (role === 'service') {
        if (msg.type === 'svc.response') {
          const pending = servicePending.get(msg.id)
          if (!pending) continue
          clearTimeout(pending.timer)
          servicePending.delete(msg.id)
          if (msg.ok) pending.resolve(msg.data)
          else pending.reject(new Error(msg.error || 'SERVICE_ERROR'))
          continue
        }
        if (msg.type === 'svc.heartbeat') {
          serviceInfo = { ...(serviceInfo || {}), ...msg }
          continue
        }
        if (msg.type === 'svc.event') {
          event('service_' + (msg.event || 'event'), msg.data || {})
          continue
        }
        continue
      }

      try {
        const data = await handleControl(msg.method, msg.params || {})
        sendLine({ id: msg.id || null, ok: true, data })
      } catch (err) {
        sendLine({ id: msg.id || null, ok: false, error: err.message })
      }
    }
  })

  socket.on('close', () => {
    if (serviceSocket === socket) {
      serviceSocket = null
      serviceInfo = null
      log('[supervisor] service control disconnected')
      for (const [id, pending] of servicePending) {
        clearTimeout(pending.timer)
        pending.reject(new Error('SERVICE_DISCONNECTED'))
        servicePending.delete(id)
      }
    }
  })
  socket.on('error', () => {})
})

if (process.platform !== 'win32') {
  try { fs.rmSync(CONTROL_SOCKET, { force: true }) } catch {}
}
controlSocket.listen(CONTROL_SOCKET, () => {
  log('[supervisor] control socket:', CONTROL_SOCKET)
  startChild()
})
controlSocket.on('error', (err) => {
  log('[supervisor] control socket error:', err.message)
  if (!child) startChild()
})

function cleanupSocket() {
  try { controlSocket.close() } catch {}
  if (process.platform !== 'win32') {
    try { fs.rmSync(CONTROL_SOCKET, { force: true }) } catch {}
  }
}

async function shutdown(signal) {
  log('[supervisor] received', signal, 'shutting down')
  await stopChild()
  cleanupSocket()
  event('supervisor_exit', { signal })
  process.exit(0)
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

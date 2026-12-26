#!/usr/bin/env node
/**
 * polaris CLI（原型）
 * 用法：
 *   node polaris.mjs start
 *   node polaris.mjs stop
 *   node polaris.mjs status
 *   node polaris.mjs restart
 *   node polaris.mjs deploy <release目录>
 *   node polaris.mjs deploy-git [ref]           git 拉取构建并部署（ref=分支/tag，默认按配置 channel）
 *   node polaris.mjs deploy-artifact <url> [sha256]  下载 artifact（.tar.gz）并部署
 *   node polaris.mjs rollback
 *   node polaris.mjs logs [行数]
 */
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

const ROOT = import.meta.dirname
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'polaris.config.json'), 'utf8'))
const CONTROL_PORT = Number(CONFIG.server.controlPort || 17781)
const LOGS = path.join(ROOT, CONFIG.paths.logsDir || 'logs')
const INSTANCE = CONFIG.instance?.name || 'polaris'
const CONTROL_SOCKET = CONFIG.server.controlSocket
  ? path.resolve(ROOT, CONFIG.server.controlSocket)
  : process.platform === 'win32'
    ? `\\\\.\\pipe\\${INSTANCE}-control`
    : path.join(path.resolve(ROOT, CONFIG.paths.dataDir || 'data'), 'control.sock')

function httpRequest(method, urlPath, body, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : ''
    const req = http.request({
      host: '127.0.0.1',
      port: CONTROL_PORT,
      path: urlPath,
      method,
      timeout: timeoutMs,
      headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {},
    }, (res) => {
      let buf = ''
      res.on('data', (c) => (buf += c))
      res.on('end', () => {
        try { resolve({ ok: res.statusCode === 200, status: res.statusCode, data: JSON.parse(buf) }) }
        catch { resolve({ ok: false, status: res.statusCode, error: buf }) }
      })
    })
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }) })
    req.on('error', (e) => resolve({ ok: false, error: e.code || e.message }))
    if (data) req.write(data)
    req.end()
  })
}

function socketRequest(method, params = {}, timeoutMs = 65000) {
  return new Promise((resolve) => {
    const socket = net.createConnection(CONTROL_SOCKET)
    let buffer = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch {}
      resolve(value)
    }
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs)
    timer.unref?.()
    socket.on('connect', () => {
      const id = String(Date.now())
      socket.write(JSON.stringify({ id, method, params }) + '\n')
    })
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const index = buffer.indexOf('\n')
      if (index < 0) return
      clearTimeout(timer)
      try {
        const msg = JSON.parse(buffer.slice(0, index))
        finish({ ok: !!msg.ok, data: msg.data, error: msg.error })
      } catch {
        finish({ ok: false, error: 'bad_response' })
      }
    })
    socket.on('error', (err) => {
      clearTimeout(timer)
      finish({ ok: false, error: err.code || err.message })
    })
  })
}

async function control(method, params = {}, timeoutMs = 65000) {
  const viaSocket = await socketRequest(method, params, timeoutMs)
  const connectionErrors = new Set(['ECONNREFUSED', 'ENOENT', 'ENOTSUP', 'EACCES', 'timeout'])
  if (viaSocket.ok || !connectionErrors.has(viaSocket.error)) return viaSocket
  const httpMethod = method === 'status' ? 'GET' : 'POST'
  return httpRequest(httpMethod, '/' + method, params, timeoutMs)
}

async function isRunning() {
  const r = await control('status')
  return r.ok && !!r.data
}

async function cmdStart() {
  if (await isRunning()) {
    console.log('Polaris 已在运行喵。用 `node polaris.mjs status` 查看。')
    return
  }
  const sup = path.join(ROOT, 'supervisor.mjs')
  const child = spawn(process.execPath, [sup], {
    cwd: ROOT,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.unref()
  const t0 = Date.now()
  while (Date.now() - t0 < 15000) {
    await sleep(300)
    if (await isRunning()) {
      console.log('Polaris 已启动喵。（supervisor 后台运行）')
      return
    }
  }
  console.error('启动超时：请检查 logs/supervisor.log')
  process.exit(1)
}

async function cmdStop() {
  const r = await control('stop')
  if (!r.ok) {
    console.log('Polaris 似乎没有在运行喵。')
    return
  }
  const t0 = Date.now()
  while (Date.now() - t0 < 10000) {
    await sleep(300)
    if (!(await isRunning())) {
      console.log('Polaris 已停止喵。')
      return
    }
  }
  console.log('已发出停止指令，但控制端口仍有响应，请稍后确认喵。')
}

async function cmdStatus() {
  const r = await control('status')
  if (!r.ok || !r.data) {
    console.log('Polaris 未运行喵。')
    return
  }
  const s = r.data
  console.log('Polaris 状态')
  console.log('  supervisor pid :', s.supervisorPid)
  console.log('  运行时长       :', s.uptimeSec + 's')
  console.log('  当前版本目录   :', s.current)
  console.log('  上一版本目录   :', s.previous ?? '（无）')
  console.log('  service pid    :', s.childPid ?? '（未运行）')
  console.log('  健康           :', s.health?.ok ? '正常 ' + JSON.stringify(s.health.body) : '异常')
  console.log('  服务控制       :', s.serviceControl?.connected ? `已连接（pid ${s.serviceControl.pid}）` : '未连接')
  console.log('  熔断           :', s.halted ? '是（崩溃循环，已停止自动重启）' : '否')
  console.log('  近10分钟重启   :', s.restartCount10m)
}

async function cmdRestart() {
  const r = await control('restart')
  if (!r.ok) return console.error('重启失败：', r.error || JSON.stringify(r.data))
  console.log(r.data.health?.ok ? '重启完成，健康检查通过喵。' : '重启后健康检查未通过喵！')
}

async function cmdDeploy(dir) {
  if (!dir) return console.error('用法: node polaris.mjs deploy <release目录>')
  const r = await control('deploy', { dir })
  if (!r.ok) {
    console.error('部署失败：', r.error || JSON.stringify(r.data))
    process.exit(1)
  }
  console.log('部署成功喵。当前版本：', r.data.current, '健康：', r.data.health?.ok ? '正常' : '异常')
}

async function cmdDeployGit(ref) {
  console.log('正在从 git 拉取并构建 release（可能要一两分钟）…')
  const r = await control('deployFromGit', { ref: ref || null }, 15 * 60 * 1000)
  if (!r.ok) {
    console.error('部署失败：', r.error || JSON.stringify(r.data))
    process.exit(1)
  }
  console.log('部署成功喵。当前版本：', r.data.current, `ref=${r.data.ref} commit=${r.data.commit} version=${r.data.version}`, '健康：', r.data.health?.ok ? '正常' : '异常')
}

async function cmdDeployArtifact(url, sha256) {
  if (!url) return console.error('用法: node polaris.mjs deploy-artifact <url> [sha256]')
  console.log('正在下载 artifact 并部署…')
  const r = await control('deployFromArtifact', { url, sha256: sha256 || '' }, 15 * 60 * 1000)
  if (!r.ok) {
    console.error('部署失败：', r.error || JSON.stringify(r.data))
    process.exit(1)
  }
  console.log('部署成功喵。当前版本：', r.data.current, '健康：', r.data.health?.ok ? '正常' : '异常')
}

async function cmdRollback() {
  const r = await control('rollback')
  if (!r.ok) {
    console.error('回滚失败：', r.error || JSON.stringify(r.data))
    process.exit(1)
  }
  console.log('回滚完成喵。当前版本：', r.data.current, '健康：', r.data.health?.ok ? '正常' : '异常')
}

function cmdLogs(n = 60) {
  const file = path.join(LOGS, 'service.log')
  if (!fs.existsSync(file)) return console.log('还没有日志喵。')
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n')
  console.log(lines.slice(-n).join('\n'))
}

const [cmd, ...rest] = process.argv.slice(2)
switch (cmd) {
  case 'start': await cmdStart(); break
  case 'stop': await cmdStop(); break
  case 'status': await cmdStatus(); break
  case 'restart': await cmdRestart(); break
  case 'deploy': await cmdDeploy(rest[0]); break
  case 'deploy-git': await cmdDeployGit(rest[0]); break
  case 'deploy-artifact': await cmdDeployArtifact(rest[0], rest[1]); break
  case 'rollback': await cmdRollback(); break
  case 'logs': cmdLogs(rest[0] ? Number(rest[0]) : 60); break
  default:
    console.log(`Polaris CLI（原型）

用法：
  node polaris.mjs start            启动（后台 supervisor）
  node polaris.mjs stop             停止
  node polaris.mjs status           查看状态
  node polaris.mjs restart          重启服务
  node polaris.mjs deploy <目录>    部署新版本（健康检查+自动回滚）
  node polaris.mjs deploy-git [ref] 从 git 拉取构建并部署（默认按 deploy.channel）
  node polaris.mjs deploy-artifact <url> [sha256]  下载 artifact 并部署
  node polaris.mjs rollback         回滚上一版
  node polaris.mjs logs [行数]      查看服务日志`)
}

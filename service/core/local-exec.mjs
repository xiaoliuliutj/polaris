/**
 * 天枢本地执行器（local-first）
 *
 * 天枢能执行的工作区工具在服务端本机执行；只有天枢没有的能力或显式指定 device 时才路由到设备。
 * 能力与 Tianji 对齐：echo / sys.info / fs.list / fs.read / fs.write / exec.run + 流式 exec 会话。
 *
 * 边界：
 *   - 路径限制在 workspace 内（safePath），越界拒绝
 *   - protect(rel) 判定为受限的路径：fs.list 标 protected，fs.read / fs.write 拒绝
 *   - 子进程环境剔除 KEY/TOKEN/SECRET/PASSWORD 等敏感变量，避免服务端凭据进入命令环境
 *   - 写工具（fs.write / exec.run）走工作区写锁（与设备共用同一锁管理器）
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { newId } from '../../packages/shared/ids.mjs'

export const LOCAL_TOOL_NAMES = Object.freeze(['echo', 'sys.info', 'fs.list', 'fs.read', 'fs.write', 'exec.run'])
const WRITE_TOOLS = new Set(['fs.write', 'exec.run'])
const EXEC_TIMEOUT_MAX_MS = 30 * 60 * 1000
const SENSITIVE_ENV = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE)/i

function hashOf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

/** 过滤敏感环境变量后的子进程环境 */
export function sanitizedEnv(env = process.env) {
  const out = {}
  for (const [k, v] of Object.entries(env)) {
    if (!SENSITIVE_ENV.test(k)) out[k] = v
  }
  return out
}

/** 跨平台杀掉子进程树（POSIX 走进程组，Windows 走 taskkill /T） */
export function killTree(child) {
  if (!child || child.exitCode !== null) return
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }) } catch {}
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch {}
    try { child.kill('SIGKILL') } catch {}
  }
}

export class LocalExecutor {
  constructor({ workspace, limits = {}, locks = null, protect = null } = {}) {
    if (!workspace) throw new Error('LocalExecutor 缺少 workspace')
    this.workspace = path.resolve(workspace)
    this.maxReadBytes = limits.maxReadBytes ?? 262144
    this.maxOutputBytes = limits.outputMaxBytes ?? 1048576
    this.maxListEntries = limits.maxListEntries ?? 500
    this.locks = locks
    this.protect = typeof protect === 'function' ? protect : () => false
    this.sessions = new Map()
    this.workspaceId = `local:${crypto.createHash('sha256').update(this.workspace).digest('hex').slice(0, 16)}`
  }

  available() {
    try { return fs.statSync(this.workspace).isDirectory() } catch { return false }
  }

  has(tool) {
    return LOCAL_TOOL_NAMES.includes(tool)
  }

  /* ---------------- 路径 ---------------- */

  _rel(abs) {
    return path.relative(this.workspace, abs).split(path.sep).join('/')
  }

  safePath(p) {
    const abs = path.resolve(this.workspace, p || '.')
    const rel = path.relative(this.workspace, abs)
    if (rel === '') return abs
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('PATH_OUTSIDE_WORKSPACE')
    return abs
  }

  _assertAccessible(abs) {
    const rel = this._rel(abs)
    if (rel && this.protect(rel)) throw new Error(`受限路径不可访问：${rel}`)
  }

  /* ---------------- 原子工具 ---------------- */

  listDir(args = {}) {
    const abs = this.safePath(args.path || '.')
    this._assertAccessible(abs)
    const entries = fs.readdirSync(abs, { withFileTypes: true }).slice(0, this.maxListEntries)
    return {
      path: this._rel(abs) || '.',
      entries: entries.map((e) => {
        const full = path.join(abs, e.name)
        let size = null
        try { size = fs.statSync(full).size } catch {}
        const item = { name: e.name, type: e.isDirectory() ? 'dir' : 'file', size }
        if (e.isFile() && this.protect(this._rel(full))) item.protected = true
        return item
      }),
    }
  }

  readFile(args = {}) {
    if (!args.path) throw new Error('缺少 path')
    const abs = this.safePath(args.path)
    this._assertAccessible(abs)
    const buf = fs.readFileSync(abs)
    if (buf.length > this.maxReadBytes) {
      throw new Error(`FILE_TOO_LARGE（${buf.length} bytes > ${this.maxReadBytes}）`)
    }
    return { path: this._rel(abs), size: buf.length, hash: hashOf(buf), content: buf.toString('utf8') }
  }

  writeFile(args = {}) {
    if (!args.path) throw new Error('缺少 path')
    const abs = this.safePath(args.path)
    this._assertAccessible(abs)
    const content = String(args.content ?? '')
    const buf = args.encoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf8')
    if (args.expectedHash) {
      let currentHash = null
      try { currentHash = hashOf(fs.readFileSync(abs)) } catch {}
      if (currentHash !== args.expectedHash) {
        throw new Error(`HASH_CONFLICT（当前: ${currentHash || '不存在'}）`)
      }
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, buf)
    return { path: this._rel(abs), bytes: buf.length, hash: hashOf(buf) }
  }

  execRun(args = {}) {
    return new Promise((resolve) => {
      const cmd = String(args.cmd || '')
      if (!cmd) return resolve({ code: null, error: 'EMPTY_COMMAND' })
      let cwd
      try { cwd = this.safePath(args.cwd || '.') } catch (err) {
        return resolve({ code: null, error: err.message })
      }
      const timeoutMs = Math.min(Number(args.timeoutMs) || 120000, EXEC_TIMEOUT_MAX_MS)
      const child = spawn(cmd, {
        shell: true,
        cwd,
        env: sanitizedEnv(),
        windowsHide: true,
        detached: process.platform !== 'win32',
      })
      let stdout = ''
      let stderr = ''
      let bytes = 0
      let timedOut = false
      let overflow = false
      const timeoutTimer = setTimeout(() => {
        timedOut = true
        killTree(child)
      }, timeoutMs)

      const collect = (chunk, target) => {
        if (overflow) return
        bytes += chunk.length
        const room = this.maxOutputBytes - (stdout.length + stderr.length)
        if (room <= 0) {
          overflow = true
          return
        }
        const text = chunk.toString('utf8')
        if (target === 'out') stdout += text.slice(0, room)
        else stderr += text.slice(0, room)
      }

      child.stdout.on('data', (c) => collect(c, 'out'))
      child.stderr.on('data', (c) => collect(c, 'err'))
      child.on('error', (err) => {
        clearTimeout(timeoutTimer)
        resolve({ code: null, stdout, stderr: stderr + '\n' + err.message, timedOut, overflow, bytes })
      })
      child.on('close', (code, signal) => {
        clearTimeout(timeoutTimer)
        resolve({ code, signal, stdout, stderr, timedOut, overflow, bytes })
      })
    })
  }

  async _handleTool(tool, args = {}) {
    if (tool === 'echo') return { echo: args }
    if (tool === 'sys.info') {
      return {
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        pid: process.pid,
        hostname: os.hostname(),
        uptimeSec: Math.round(os.uptime()),
        workspace: this.workspace,
        executor: 'tianshu-local',
      }
    }
    if (tool === 'fs.list') return this.listDir(args)
    if (tool === 'fs.read') return this.readFile(args)
    if (tool === 'fs.write') return this.writeFile(args)
    if (tool === 'exec.run') return this.execRun(args)
    throw new Error(`UNKNOWN_TOOL: ${tool}`)
  }

  /** 本地工具调用：写工具按工作区加写锁（有 runId 时由 run 结束时统一释放） */
  async call(tool, args = {}, ctx = {}) {
    if (!this.has(tool)) throw new Error(`本地执行器不支持：${tool}`)
    if (!this.available()) throw new Error(`本地工作区不存在：${this.workspace}`)
    const needsLock = WRITE_TOOLS.has(tool)
    const callId = newId('lcall')
    const lockRunId = ctx.runId || callId
    const holdLock = needsLock && !!ctx.runId
    if (needsLock && this.locks) {
      this.locks.acquire(ctx.userId, this.workspaceId, { runId: lockRunId, deviceId: 'local' })
    }
    try {
      return await this._handleTool(tool, args)
    } finally {
      if (needsLock && this.locks && !holdLock) {
        try { this.locks.release(ctx.userId, this.workspaceId, lockRunId) } catch {}
      }
    }
  }

  /* ---------------- 流式 exec 会话 ---------------- */

  isLocalExec(execId) {
    return this.sessions.has(execId)
  }

  startSession({ userId, msg, client = null }) {
    const send = (evt) => { try { client?.send(JSON.stringify(evt)) } catch {} }
    const { execId, cmd, cwd, timeoutMs } = msg
    if (!execId || !cmd) {
      send({ type: 'exec.exit', execId, error: 'BAD_EXEC_START' })
      return { execId, deviceId: 'local' }
    }
    let workdir
    try {
      workdir = this.safePath(cwd || '.')
    } catch (err) {
      send({ type: 'exec.exit', execId, error: err.message })
      return { execId, deviceId: 'local' }
    }
    const lockRunId = `exec:${execId}`
    if (this.locks) {
      this.locks.acquire(userId, this.workspaceId, { runId: lockRunId, deviceId: 'local' })
    }
    const timeout = Math.min(Number(timeoutMs) || 120000, EXEC_TIMEOUT_MAX_MS)
    const session = {
      userId,
      client,
      child: null,
      startedAt: Date.now(),
      bytes: 0,
      timedOut: false,
      cancelled: false,
      timeoutTimer: null,
      lockRunId,
    }
    this.sessions.set(execId, session)

    const child = spawn(cmd, {
      shell: true,
      cwd: workdir,
      env: sanitizedEnv(),
      windowsHide: true,
      detached: process.platform !== 'win32',
    })
    session.child = child
    session.timeoutTimer = setTimeout(() => {
      session.timedOut = true
      killTree(child)
    }, timeout)

    child.stdout.on('data', (chunk) => {
      if (session.bytes >= this.maxOutputBytes) return
      session.bytes += chunk.length
      send({ type: 'exec.stdout', execId, data: chunk.toString('utf8') })
    })
    child.stderr.on('data', (chunk) => {
      if (session.bytes >= this.maxOutputBytes) return
      session.bytes += chunk.length
      send({ type: 'exec.stderr', execId, data: chunk.toString('utf8') })
    })
    child.on('error', (err) => {
      clearTimeout(session.timeoutTimer)
      this.sessions.delete(execId)
      this._releaseSessionLock(userId, lockRunId)
      send({ type: 'exec.exit', execId, error: err.message })
    })
    child.on('close', (code, signal) => {
      clearTimeout(session.timeoutTimer)
      this.sessions.delete(execId)
      this._releaseSessionLock(userId, lockRunId)
      send({
        type: 'exec.exit',
        execId,
        code,
        signal,
        timedOut: session.timedOut,
        cancelled: session.cancelled,
        bytes: session.bytes,
      })
    })

    send({ type: 'exec.started', execId, pid: child.pid, workspace: workdir, deviceId: 'local' })
    return { execId, deviceId: 'local' }
  }

  controlSession(userId, msg) {
    const session = this.sessions.get(msg.execId)
    const send = (evt) => { try { session?.client?.send(JSON.stringify(evt)) } catch {} }
    if (!session || session.userId !== userId) {
      if (msg.type === 'exec.status') {
        send({ type: 'exec.status', execId: msg.execId, running: false, error: 'NOT_FOUND' })
      }
      return false
    }
    if (msg.type === 'exec.write') {
      try { session.child.stdin.write(String(msg.data ?? '')) } catch {}
      return true
    }
    if (msg.type === 'exec.cancel') {
      session.cancelled = true
      killTree(session.child)
      return true
    }
    if (msg.type === 'exec.status') {
      send({
        type: 'exec.status',
        execId: msg.execId,
        running: true,
        pid: session.child.pid,
        startedAt: session.startedAt,
        bytes: session.bytes,
      })
      return true
    }
    return false
  }

  cancelForClient(client) {
    for (const session of this.sessions.values()) {
      if (session.client !== client) continue
      session.cancelled = true
      killTree(session.child)
    }
  }

  cancelAll() {
    for (const session of this.sessions.values()) {
      clearTimeout(session.timeoutTimer)
      killTree(session.child)
    }
    this.sessions.clear()
  }

  _releaseSessionLock(userId, lockRunId) {
    if (!this.locks) return
    try { this.locks.release(userId, this.workspaceId, lockRunId) } catch {}
  }
}

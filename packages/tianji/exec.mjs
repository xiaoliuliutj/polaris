/**
 * Tianji 执行会话：长时、有状态、流式
 *
 * 与短时工具的区别：exec 会话支持 stdin 写入、取消、30 分钟超时、1MB 输出上限。
 */
import { spawn } from 'node:child_process'

export class ExecSessions {
  constructor({ safePath, killTree, maxOutputBytes }) {
    this.safePath = safePath
    this.killTree = killTree
    this.maxOutputBytes = maxOutputBytes
    this.sessions = new Map()
  }

  start(msg, send) {
    const { execId, cmd, cwd, timeoutMs } = msg
    if (!execId || !cmd) {
      send({ type: 'exec.exit', execId, error: 'BAD_EXEC_START' })
      return
    }
    let workdir
    try { workdir = this.safePath(cwd || '.') } catch (err) {
      send({ type: 'exec.exit', execId, error: err.message })
      return
    }

    const timeout = Math.min(Number(timeoutMs) || 120000, 30 * 60 * 1000)
    const session = { child: null, startedAt: Date.now(), bytes: 0, timedOut: false, cancelled: false, timeoutTimer: null }
    this.sessions.set(execId, session)

    const child = spawn(cmd, { shell: true, cwd: workdir, env: process.env, windowsHide: true })
    session.child = child
    session.timeoutTimer = setTimeout(() => {
      session.timedOut = true
      this.killTree(child)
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
      send({ type: 'exec.exit', execId, error: err.message })
    })
    child.on('close', (code, signal) => {
      clearTimeout(session.timeoutTimer)
      this.sessions.delete(execId)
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

    send({ type: 'exec.started', execId, pid: child.pid, workspace: workdir })
  }

  control(msg, send) {
    const session = this.sessions.get(msg.execId)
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
      this.killTree(session.child)
      return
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
    }
  }

  killAll() {
    for (const session of this.sessions.values()) {
      clearTimeout(session.timeoutTimer)
      this.killTree(session.child)
    }
    this.sessions.clear()
  }
}

/**
 * Claude Agent SDK 常驻会话（云端主会话 warm session）
 *
 * 移植自 Jarvis 的 streaming-input 保活做法：同一会话（用户+sessionId）复用同一个 claude CLI 进程，
 * 避免每回合重新拉起 CLI 与全部 MCP 工具子进程（冷启 6~8 秒 → 热 0.6~0.7 秒）。
 * 空闲 TTL / 配置指纹变化 / 回合打断时销毁并杀掉整棵进程树；下次回合按 resumeSessionId 续上下文。
 */
import { query } from '@anthropic-ai/claude-agent-sdk'
import { spawn } from 'node:child_process'

export function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      killer.on('error', () => {})
      killer.unref?.()
    } else {
      try { process.kill(pid, 'SIGTERM') } catch {}
      const killer = spawn('pkill', ['-TERM', '-P', String(pid)], { stdio: 'ignore' })
      killer.on('error', () => {})
      killer.unref?.()
    }
  } catch {}
}

function createInputChannel() {
  const queue = []
  let resolveNext = null
  let closed = false
  return {
    push(text) {
      if (closed) return false
      const message = {
        type: 'user',
        session_id: '',
        message: { role: 'user', content: [{ type: 'text', text: String(text ?? '') }] },
        parent_tool_use_id: null,
      }
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = null
        resolve({ value: message, done: false })
      } else {
        queue.push(message)
      }
      return true
    },
    close() {
      if (closed) return
      closed = true
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = null
        resolve({ value: undefined, done: true })
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (queue.length) return Promise.resolve({ value: queue.shift(), done: false })
          if (closed) return Promise.resolve({ value: undefined, done: true })
          return new Promise((resolve) => { resolveNext = resolve })
        },
        return() { return Promise.resolve({ value: undefined, done: true }) },
        throw(err) { return Promise.reject(err) },
      }
    },
  }
}

const CLOSE_WAIT_MS = 3000

export class AgentSession {
  constructor({ sdkOptions = {}, resumeSessionId = null, idleMs = 0, onDispose = null } = {}) {
    this.idleMs = Number(idleMs) > 0 ? Number(idleMs) : 0
    this.onDispose = onDispose
    this.dead = false
    this.disposed = false
    this.busy = false
    this.activeSessionId = resumeSessionId || null
    this.cliPid = null
    this.currentTurn = null
    this.idleTimer = null
    this.disposeReason = ''
    this.resolveClosed = null
    this.closedPromise = new Promise((resolve) => { this.resolveClosed = resolve })

    this.abortController = new AbortController()
    this.input = createInputChannel()
    this.q = query({
      prompt: this.input,
      options: {
        ...sdkOptions,
        ...(resumeSessionId ? { resume: resumeSessionId } : {}),
        abortController: this.abortController,
        onProcessSpawned: (pid) => { if (Number.isInteger(pid)) this.cliPid = pid },
      },
    })
    this.reader = this.readLoop()
  }

  async getContextUsage() {
    if (this.disposed || typeof this.q?.getContextUsage !== 'function') return null
    return this.q.getContextUsage({ detail: 'summary' })
  }

  async *runTurn(prompt, { abortController = null } = {}) {
    if (this.disposed || this.dead) throw new Error('Agent 会话已关闭')
    if (this.currentTurn || this.busy) throw new Error('Agent 会话正忙')
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null }
    const turn = { queue: [], resultSeen: false, ended: false, aborted: false, error: null, resolveWake: null }
    this.currentTurn = turn
    this.busy = true
    const wake = () => {
      if (turn.resolveWake) {
        const resolve = turn.resolveWake
        turn.resolveWake = null
        resolve()
      }
    }
    turn.wake = wake
    const onAbort = () => {
      if (turn.aborted) return
      turn.aborted = true
      this.dispose('turn-abort')
    }
    if (abortController) {
      if (abortController.signal.aborted) onAbort()
      else abortController.signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      if (!this.disposed && !this.input.push(prompt)) throw new Error('Agent 会话已关闭')
      while (true) {
        if (turn.queue.length) { yield turn.queue.shift(); continue }
        if (turn.ended) { if (turn.error) throw turn.error; return }
        if (this.disposed && !turn.ended) return
        await new Promise((resolve) => { turn.resolveWake = resolve })
      }
    } finally {
      abortController?.signal?.removeEventListener('abort', onAbort)
      if (this.currentTurn === turn) { this.currentTurn = null; this.busy = false }
      if (turn.resultSeen && !turn.aborted && !this.disposed) this.scheduleIdleDispose()
      else if (!turn.resultSeen && !turn.aborted && !this.disposed) this.dispose('consumer-closed')
    }
  }

  endCurrentTurn({ aborted = false, error = null } = {}) {
    const turn = this.currentTurn
    if (!turn || turn.ended) return
    turn.ended = true
    if (aborted) turn.aborted = true
    if (!turn.resultSeen && error) turn.error = error
    turn.wake?.()
  }

  handleMessage(msg) {
    const type = msg?.type
    if (type === 'system') {
      if (msg.subtype !== 'init') return
      if (msg.session_id) this.activeSessionId = msg.session_id
    } else if (type !== 'assistant' && type !== 'result') {
      return
    }
    const turn = this.currentTurn
    if (!turn || turn.resultSeen) {
      if (type === 'result' || type === 'assistant') {
        console.warn('[agent-session] 空闲时收到未请求的 SDK 消息，已忽略:', type, msg.subtype || '')
      }
      return
    }
    turn.queue.push(msg)
    if (type === 'result') { turn.resultSeen = true; turn.ended = true }
    turn.wake?.()
  }

  async readLoop() {
    let failure = null
    try {
      for await (const msg of this.q) this.handleMessage(msg)
    } catch (err) {
      failure = err
    } finally {
      if (!this.disposed) {
        const aborted = this.abortController.signal.aborted
        this.dispose(aborted ? 'aborted' : 'eof', failure)
      } else if (this.currentTurn) {
        const aborted = this.disposeReason === 'turn-abort' || this.disposeReason === 'aborted'
        this.endCurrentTurn({ aborted, error: aborted ? null : (failure || new Error('Agent 会话已结束')) })
      }
      this.resolveClosed?.()
    }
  }

  scheduleIdleDispose() {
    if (!this.idleMs || this.disposed) return
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => { this.idleTimer = null; this.dispose('idle') }, this.idleMs)
    this.idleTimer.unref?.()
  }

  dispose(reason = 'dispose', failure = null) {
    if (this.disposed) return
    this.disposed = true
    this.dead = true
    this.disposeReason = reason
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null }
    const aborted = reason === 'turn-abort' || reason === 'aborted'
    if (this.currentTurn) {
      this.endCurrentTurn({ aborted, error: aborted ? null : (failure || new Error(`Agent 会话已关闭（${reason}）`)) })
    }
    try { this.onDispose?.(this) } catch {}
    killProcessTree(this.cliPid)
    try { this.abortController.abort(new Error(reason)) } catch {}
    this.input.close()
  }

  async disposeAsync(reason = 'dispose') {
    this.dispose(reason)
    await Promise.race([
      this.closedPromise,
      new Promise((resolve) => { const timer = setTimeout(resolve, CLOSE_WAIT_MS); timer.unref?.() }),
    ])
  }
}

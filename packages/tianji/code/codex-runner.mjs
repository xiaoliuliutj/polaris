/**
 * codex 回合执行器（PC 代码 worker）
 *
 * 约定（docs/PC-CODE-WORKER-DESIGN.md §2.5 / §4）：
 *   - 每个回合一个进程：codex exec（新线程）或 codex exec resume --all <threadId>（续线程）
 *   - prompt 从 stdin 传入并关闭；--json 解析 JSONL 事件
 *   - 见到 turn.completed 立即判定回合结束并杀整棵进程树（不等进程 close，避免 ~15 s 白等）
 *   - 超时 / AbortSignal 取消：杀整棵进程树（Windows taskkill /T /F）
 *   - 错误分类：quota / timeout / aborted / codex_error
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      killer.on('error', () => {})
      killer.unref?.()
    } else {
      try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch {} }
    }
  } catch {}
}

/** 解析 codex 可执行入口：优先 node + codex.js（Windows 下避免 .cmd 的 shell 转义问题） */
export function resolveCodexCommand(bin = 'codex', env = process.env) {
  const raw = String(bin || 'codex')
  if (/\.(c|m)?js$/i.test(raw) && fs.existsSync(raw)) return { cmd: process.execPath, prefix: [raw], shell: false }
  if (raw !== 'codex' && fs.existsSync(raw)) return { cmd: raw, prefix: [], shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(raw) }
  if (process.platform === 'win32') {
    const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    const js = path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    if (fs.existsSync(js)) return { cmd: process.execPath, prefix: [js], shell: false }
  }
  return { cmd: raw, prefix: [], shell: process.platform === 'win32' }
}

export function isQuotaError(text) {
  return /quota_exhausted|预扣费额度失败|额度耗尽|额度不足|insufficient_quota|exceeded your current quota|status 403|403 Forbidden|401 Unauthorized|authentication failed|invalid api key/i.test(String(text || ''))
}

/** 中转站/上游 5xx 或 HTML 错误页（如 "unexpected status 512 ... 订单状态异常"），与 codex 自身逻辑错误区分 */
export function isProviderError(text) {
  const s = String(text || '')
  if (!s) return false
  if (/订单状态异常/.test(s)) return true
  if (/unexpected status 5\d\d\b/i.test(s)) return true
  if (/\b(?:500 Internal Server Error|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|512 Payment Required|520|521|522|523|524)\b/i.test(s)) return true
  if (/(?:status|HTTP)[^\n]{0,24}\b5\d\d\b[^\n]{0,80}(?:<!doctype html|<html|<title)/i.test(s)) return true
  return false
}

/** 从 worker 配置读取工具链路径，注入 codex 子进程环境（Android SDK / JDK / Gradle） */
export function toolchainEnv(toolchain = {}, baseEnv = process.env) {
  const out = {}
  const androidHome = String(toolchain?.androidHome || '').trim()
  const javaHome = String(toolchain?.javaHome || '').trim()
  const gradleHome = String(toolchain?.gradleHome || '').trim()
  if (androidHome) {
    out.ANDROID_HOME = androidHome
    out.ANDROID_SDK_ROOT = androidHome
  }
  if (javaHome) out.JAVA_HOME = javaHome
  const prepend = []
  if (gradleHome) {
    out.GRADLE_HOME = gradleHome
    const gradleBin = path.join(gradleHome, 'bin')
    if (fs.existsSync(gradleBin)) prepend.push(gradleBin)
  }
  if (javaHome) {
    const javaBin = path.join(javaHome, 'bin')
    if (fs.existsSync(javaBin)) prepend.push(javaBin)
  }
  if (prepend.length) {
    const pathKey = Object.keys(baseEnv || {}).find((k) => k.toLowerCase() === 'path') || 'PATH'
    const cur = String(baseEnv?.[pathKey] || '')
    out[pathKey] = [...prepend, cur].filter(Boolean).join(path.delimiter)
  }
  return out
}

export function worktreeCacheEnv(worktree) {
  const wd = path.resolve(String(worktree || ''))
  const suffix = createHash('sha256').update(wd).digest('hex').slice(0, 20)
  const root = path.join(os.tmpdir(), `polaris-codex-cache-${suffix}`)
  const dirs = {
    gradle: path.join(root, 'gradle'),
    npm: path.join(root, 'npm'),
    xdg: path.join(root, 'xdg'),
    android: path.join(root, 'android'),
    tmp: path.join(root, 'tmp'),
  }
  fs.mkdirSync(root, { recursive: true })
  Object.values(dirs).forEach((dir) => fs.mkdirSync(dir, { recursive: true }))
  return {
    GRADLE_USER_HOME: dirs.gradle,
    npm_config_cache: dirs.npm,
    XDG_CACHE_HOME: dirs.xdg,
    ANDROID_USER_HOME: dirs.android,
    TMPDIR: dirs.tmp,
    TMP: dirs.tmp,
    TEMP: dirs.tmp,
  }
}

export class CodexRunner {
  constructor({ bin = 'codex', timeouts = {}, log = console, env = process.env, toolchain = {}, model = {} } = {}) {
    this.bin = bin
    this.timeouts = { plannerMs: 600000, epicPlannerMs: 900000, devMs: 1800000, testerMs: 1200000, queryMs: 600000, conflictMs: 900000, ...(timeouts || {}) }
    this.log = log
    this.env = env
    this.toolchain = toolchain || {}
    this.model = model || {}
    this.active = new Map() // runId -> { pid, startedAt, profile }
  }

  get activeCount() { return this.active.size }

  timeoutFor(profile) {
    const map = {
      planner: this.timeouts.plannerMs,
      'epic-planner': this.timeouts.epicPlannerMs,
      dev: this.timeouts.devMs,
      tester: this.timeouts.testerMs,
      query: this.timeouts.queryMs,
      'conflict-fix': this.timeouts.conflictMs,
    }
    return Number(map[profile]) > 0 ? Number(map[profile]) : 1800000
  }

  /**
   * 跑一个 codex 回合。
   * @param {object} opts
   * @param {'planner'|'epic-planner'|'dev'|'tester'|'query'|'conflict-fix'} opts.profile
   * @param {string} opts.worktree  cwd（必须是该线程首次创建时的 cwd，resume 也在此 cwd 下）
   * @param {string} opts.prompt   通过 stdin 传入
   * @param {string|null} opts.threadId 续线程时传
   * @param {AbortSignal} opts.signal
   * @param {Function} opts.onEvent  (ev) => void
   */
  runTurn({ profile = 'dev', worktree, prompt, threadId = null, signal = null, timeoutMs = null, runKey = null, onEvent = null } = {}) {
    const wd = path.resolve(String(worktree || ''))
    if (!fs.existsSync(wd)) return Promise.reject(new Error(`worktree 不存在：${wd}`))
    if (!prompt || !String(prompt).trim()) return Promise.reject(new Error('prompt 不能为空'))
    const effectiveTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.timeoutFor(profile)
    const sandbox = profile === 'planner' || profile === 'epic-planner' ? 'read-only' : 'workspace-write'
    const outFile = path.join(os.tmpdir(), `polaris-codex-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`)
    // Windows 下 codex 0.180 的旧沙箱默认拦截所有 shell 命令（CreateProcess rejected by policy）；
    // 启用 codex 自带的 experimental_windows_sandbox 后 read-only / workspace-write 才能正常跑命令（实测：只读禁写、可写模式可写）。
    // 这里仍保持各 profile 的沙箱模式，不使用 danger-full-access。
    const winSandbox = process.platform === 'win32' ? ['--enable', 'experimental_windows_sandbox'] : []
    const modelId = typeof this.model.model === 'string' && this.model.model.trim() ? this.model.model.trim() : null
    const reasoningEffort = typeof this.model.reasoningEffort === 'string' && this.model.reasoningEffort.trim() ? this.model.reasoningEffort.trim() : 'high'
    const args = ['exec', ...(modelId ? ['-m', modelId] : []), '--effort', reasoningEffort]
    if (threadId) {
      args.push('resume', '--all', '--skip-git-repo-check', '--json', '-o', outFile, ...winSandbox, String(threadId), '-')
    } else {
      args.push('--skip-git-repo-check', '--no-subagents', ...winSandbox, '-s', sandbox, '-C', wd, '--json', '-o', outFile, '-')
    }
    const { cmd, prefix, shell } = resolveCodexCommand(this.bin, this.env)
    const childEnv = { ...this.env, ...worktreeCacheEnv(wd), ...toolchainEnv(this.toolchain, this.env) }

    return new Promise((resolve) => {
      const startedAt = Date.now()
      const result = {
        profile, threadId: threadId || null, finalMessage: '', usage: null, events: [],
        exitCode: null, signal: null, stderrTail: '', stdoutTail: '',
        timedOut: false, aborted: false, completed: false, errorText: '', errorKind: null,
        durationMs: 0,
      }
      let child = null
      let settled = false
      let killTimer = null
      let timeoutTimer = null
      let stderrBuf = ''
      let stdoutBuf = ''
      let lineBuf = ''

      const finish = (extra = {}) => {
        if (settled) return
        settled = true
        if (timeoutTimer) clearTimeout(timeoutTimer)
        if (killTimer) clearTimeout(killTimer)
        if (signal) signal.removeEventListener?.('abort', onAbort)
        if (runKey) this.active.delete(runKey)
        result.durationMs = Date.now() - startedAt
        result.exitCode = child?.exitCode ?? null
        result.signal = child?.signalCode ?? null
        result.stderrTail = stderrBuf.slice(-6000)
        result.stdoutTail = stdoutBuf.slice(-3000)
        // 没解析到最终消息时退回 -o 文件
        if (!result.finalMessage) {
          try { result.finalMessage = fs.readFileSync(outFile, 'utf8').trim() } catch {}
        }
        try { fs.rmSync(outFile, { force: true }) } catch {}
        if (!result.errorKind) {
          const text = `${result.errorText}\n${result.stderrTail}\n${result.stdoutTail}`
          if (result.aborted) result.errorKind = 'aborted'
          else if (result.timedOut) result.errorKind = 'timeout'
          else if (isQuotaError(text)) result.errorKind = 'quota'
          // 回合已正常 turn.completed 且拿到最终消息时，进程是我们按约定主动 kill 的（exitCode 非 0 属正常），不算失败
          else if (!result.completed || !result.finalMessage) {
            result.errorKind = isProviderError(text) ? 'provider_error' : 'codex_error'
          }
        }
        resolve({ ...result, ...extra })
      }

      const kill = () => {
        if (!child?.pid) return
        killTree(child.pid)
      }
      const onAbort = () => {
        result.aborted = true
        kill()
        killTimer = setTimeout(() => finish(), 2500)
      }
      if (signal) {
        if (signal.aborted) { result.aborted = true; finish(); return }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      const handleEvent = (ev) => {
        if (!ev || typeof ev !== 'object') return
        const type = ev.type
        if (type === 'thread.started' && ev.thread_id) {
          result.threadId = ev.thread_id
        } else if (type === 'turn.completed') {
          result.completed = true
          if (ev.usage) result.usage = ev.usage
          // 回合已结束：立刻杀进程，别等它自己慢慢退出（实测还要 ~15 s）
          killTimer = setTimeout(() => { kill(); setTimeout(() => finish(), 1500) }, 80)
        } else if (type === 'turn.failed' || type === 'error') {
          result.errorText += `\n${ev.message || ev.error?.message || JSON.stringify(ev).slice(0, 500)}`
        } else if (type === 'item.completed' || type === 'item.started') {
          const item = ev.item || {}
          if (type === 'item.completed' && item.type === 'agent_message' && item.text) result.finalMessage = item.text
          if (type === 'item.completed') {
            const summary = item.type === 'agent_message' ? { itemType: item.type, text: String(item.text || '').slice(0, 1200) }
              : item.type === 'command_execution' ? { itemType: item.type, command: String(item.command || '').slice(0, 400), exitCode: item.exit_code ?? null, status: item.status || null }
                : item.type === 'file_change' ? { itemType: item.type, changes: item.changes || null, status: item.status || null }
                  : { itemType: item.type || 'item', status: item.status || null }
            result.events.push({ type: 'item', ts: Date.now(), ...summary })
            if (result.events.length > 60) result.events.splice(0, result.events.length - 60)
          }
        }
        if (type === 'item.completed' || type === 'turn.completed' || type === 'turn.started' || type === 'error' || type === 'turn.failed') {
          try { onEvent?.({ type, raw: ev }) } catch {}
        }
      }

      try {
        child = spawn(cmd, [...prefix, ...args], {
          cwd: wd,
          env: childEnv,
          shell,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch (err) {
        result.errorText = `spawn 失败：${err?.message || err}`
        result.errorKind = 'codex_error'
        finish()
        return
      }
      if (runKey) this.active.set(runKey, { pid: child.pid, startedAt, profile })

      timeoutTimer = setTimeout(() => {
        result.timedOut = true
        kill()
        killTimer = setTimeout(() => finish(), 2500)
      }, effectiveTimeout)

      child.on('error', (err) => {
        result.errorText += `\n${err?.message || err}`
        finish()
      })
      child.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8')
        stdoutBuf += text
        lineBuf += text
        let idx
        while ((idx = lineBuf.indexOf('\n')) >= 0) {
          const line = lineBuf.slice(0, idx).trim()
          lineBuf = lineBuf.slice(idx + 1)
          if (!line) continue
          let ev = null
          try { ev = JSON.parse(line) } catch { continue }
          handleEvent(ev)
        }
      })
      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8')
        if (stderrBuf.length > 20000) stderrBuf = stderrBuf.slice(-12000)
      })
      child.on('close', (code, sig) => {
        result.exitCode = code
        result.signal = sig
        // 正常情况下 turn.completed 已安排 finish；进程提前退出也收尾
        if (!killTimer || result.completed) finish()
        else setTimeout(() => finish(), 120)
      })

      try {
        child.stdin.write(String(prompt))
        child.stdin.end()
      } catch (err) {
        result.errorText += `\nstdin 写入失败：${err?.message || err}`
        kill()
      }
    })
  }

  /** 中断某个正在跑的回合（daemon 通过 AbortController 也行，这里按 runKey 兜底） */
  kill(runKey) {
    const act = this.active.get(runKey)
    if (act?.pid) killTree(act.pid)
  }
}

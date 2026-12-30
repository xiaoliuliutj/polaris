/**
 * Tianji 工具实现（Windows 执行器）
 *
 * 短时原子工具：echo / sys.info / fs.list / fs.read / fs.write / exec.run
 * 桌面工具：screenshot / mouse_control / keyboard_control / input_session / browser_control（见 desktop.mjs）
 * 长时执行会话在 exec.mjs。
 *
 * 默认工作区（workspace）：相对路径与 exec 默认 cwd 的基准目录；绝对路径可访问任意目录（不设边界）。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { screenshot, camera, mouseControl, keyboardControl, inputSession, browserControl } from './desktop.mjs'
import { adminSetup, adminStatus, adminExec } from './admin.mjs'

export const TIANJI_CAPS = [
  'echo', 'sys.info', 'fs.list', 'fs.read', 'fs.write', 'exec', 'exec.run',
  'screenshot', 'camera', 'mouse_control', 'keyboard_control', 'input_session', 'browser_control',
  'admin.exec', 'admin.setup', 'admin.status',
  // PC 代码 worker 能力（仅当本机配置了代码 worker 时由 index.mjs 追加到 hello.caps）
  'code.v1',
]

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

export function createTools({ workspace, limits }) {
  const maxReadBytes = limits.maxReadBytes
  const maxOutputBytes = limits.outputMaxBytes
  const maxListEntries = limits.maxListEntries

  /** 默认工作区是相对路径的基准；绝对路径原样使用（可访问任意目录，不再限制在工作区内） */
  function safePath(p) {
    const raw = String(p ?? '').trim()
    if (!raw) return workspace
    return path.resolve(workspace, raw)
  }

  /** 展示用路径：工作区内给相对路径，工作区外给绝对路径 */
  function displayPath(abs) {
    const rel = path.relative(workspace, abs)
    if (rel === '') return '.'
    if (rel.startsWith('..') || path.isAbsolute(rel)) return abs
    return rel
  }

  function listDir(args) {
    const abs = safePath(args.path || '.')
    const entries = fs.readdirSync(abs, { withFileTypes: true }).slice(0, maxListEntries)
    return {
      path: displayPath(abs),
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
    if (buf.length > maxReadBytes) {
      throw new Error(`FILE_TOO_LARGE（${buf.length} bytes > ${maxReadBytes}）`)
    }
    return { path: displayPath(abs), size: buf.length, hash: hashOf(buf), content: buf.toString('utf8') }
  }

  function writeFile(args) {
    const abs = safePath(args.path)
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
    return { path: displayPath(abs), bytes: buf.length, hash: hashOf(buf) }
  }

  function execRun(args) {
    return new Promise((resolve) => {
      const cmd = String(args.cmd || '')
      if (!cmd) return resolve({ code: null, error: 'EMPTY_COMMAND' })
      const cwd = safePath(args.cwd || '.')
      const timeoutMs = Math.min(Number(args.timeoutMs) || 120000, 30 * 60 * 1000)
      const child = spawn(cmd, { shell: true, cwd, env: process.env, windowsHide: true })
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
        const room = maxOutputBytes - (stdout.length + stderr.length)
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

  async function handleTool(msg) {
    const { tool, args = {} } = msg
    if (tool === 'echo') return { echo: args }
    if (tool === 'sys.info') {
      return {
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        pid: process.pid,
        hostname: os.hostname(),
        uptimeSec: Math.round(os.uptime()),
        workspace,
      }
    }
    if (tool === 'fs.list') return listDir(args)
    if (tool === 'fs.read') return readFile(args)
    if (tool === 'fs.write') return writeFile(args)
    if (tool === 'exec.run') return execRun(args)
    if (tool === 'screenshot') return screenshot(args)
    if (tool === 'camera') return camera(args)
    if (tool === 'mouse_control') return mouseControl(args)
    if (tool === 'keyboard_control') return keyboardControl(args)
    if (tool === 'input_session') return inputSession(args)
    if (tool === 'browser_control') return browserControl(args)
    if (tool === 'admin.exec') return adminExec(args)
    if (tool === 'admin.setup') return adminSetup(args)
    if (tool === 'admin.status') return adminStatus(args)
    throw new Error('UNKNOWN_TOOL')
  }

  return { handleTool, safePath, killTree }
}

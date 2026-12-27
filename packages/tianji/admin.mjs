/**
 * Tianji 管理员桥（Windows，对齐 Jarvis 的 admin_request）
 *
 * 原理：
 *   1. setup：弹出 UAC，以管理员身份注册计划任务 PolarisAdminBridge（最高权限，按需运行）。
 *      之后触发该任务不再需要 UAC。
 *   2. exec：写 request.json + cmd-<id>.ps1 → schtasks /run → 轮询 result-<id>.json → 返回输出。
 *   3. status：任务是否注册、最近执行 ID、审计日志尾部。
 *
 * 数据目录：%USERPROFILE%\.polaris\admin-bridge（request.json / cmd-*.ps1 / result-*.json / audit.log）
 * 说明：这是「主人知情并手动授权」的通道（云端 admin_request 先走天权 App 审批），不是安全边界。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'

const SCRIPTS = path.join(import.meta.dirname, 'scripts')
const DIR = path.join(os.homedir(), '.polaris', 'admin-bridge')
const TASK_NAME = 'PolarisAdminBridge'
const POWERSHELL = 'powershell.exe'

function run(file, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, ...opts }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0
      resolve({ code, stdout: stdout || '', stderr: stderr || '' })
    })
  })
}

async function taskExists() {
  const r = await run('schtasks.exe', ['/query', '/tn', TASK_NAME])
  return r.code === 0
}

export async function adminSetup() {
  if (await taskExists()) {
    return { ok: true, already: true, taskName: TASK_NAME, message: `计划任务 ${TASK_NAME} 已存在，无需重复注册` }
  }
  const r = await run(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(SCRIPTS, 'launch-setup.ps1')], { timeout: 200 * 1000 })
  if (r.code !== 0) {
    const hint = r.code === 1223 ? '（主人在 UAC 弹窗点了「否」或未处理）' : ''
    const detail = (r.stderr || r.stdout || '').trim().slice(0, 800)
    throw new Error(`注册计划任务失败，退出码 ${r.code}${hint}${detail ? '：' + detail : ''}`)
  }
  if (!(await taskExists())) throw new Error(`脚本执行完成但未查到任务 ${TASK_NAME}`)
  return { ok: true, already: false, taskName: TASK_NAME, message: `已注册计划任务 ${TASK_NAME}（最高权限，按需运行）` }
}

export async function adminStatus() {
  const registered = await taskExists()
  let lastRunId = ''
  try { lastRunId = fs.readFileSync(path.join(DIR, 'last-run-id.txt'), 'utf8').trim() } catch {}
  let auditTail = ''
  try {
    auditTail = fs.readFileSync(path.join(DIR, 'audit.log'), 'utf8').trim().split(/\r?\n/).slice(-5).join('\n')
  } catch {}
  let taskInfo = ''
  if (registered) {
    const q = await run('schtasks.exe', ['/query', '/tn', TASK_NAME, '/fo', 'LIST', '/v'])
    taskInfo = String(q.stdout || '').trim().slice(0, 800)
  }
  return { taskName: TASK_NAME, registered, lastRunId: lastRunId || null, auditTail: auditTail || null, taskInfo: taskInfo || null }
}

export async function adminExec({ command, workDir, timeoutSec } = {}) {
  const cmd = String(command || '').trim()
  if (!cmd) throw new Error('缺少 command')
  if (!(await taskExists())) throw new Error(`尚未注册管理员通道：请先执行 admin_request action=setup（在 PC 上点一次 UAC）`)

  fs.mkdirSync(DIR, { recursive: true })
  const id = Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex')
  const resultFile = path.join(DIR, `result-${id}.json`)
  const cmdFile = path.join(DIR, `cmd-${id}.ps1`)
  // 命令写成 .ps1 文件执行（带 BOM，保证中文正常）
  fs.writeFileSync(cmdFile, '﻿' + cmd, 'utf8')

  const request = {
    id,
    commandFile: cmdFile,
    commandPreview: cmd.slice(0, 2000),
    workDir: workDir || null,
    timeoutSec: Math.min(Math.max(Number(timeoutSec) || 120, 10), 1800),
    createdAt: new Date().toISOString(),
  }
  fs.writeFileSync(path.join(DIR, 'request.json'), JSON.stringify(request, null, 2), 'utf8')

  const trigger = await run('schtasks.exe', ['/run', '/tn', TASK_NAME])
  if (trigger.code !== 0) {
    throw new Error(`触发计划任务失败（${trigger.code}）：${(trigger.stderr || trigger.stdout || '').trim() || '未知错误'}`)
  }

  const deadline = Date.now() + (request.timeoutSec + 90) * 1000
  let result = null
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 400))
    if (!fs.existsSync(resultFile)) continue
    try {
      const raw = fs.readFileSync(resultFile, 'utf8').replace(/^﻿/, '')
      const parsed = JSON.parse(raw)
      if (parsed && parsed.id === id) { result = parsed; break }
    } catch {}
  }

  try { fs.unlinkSync(cmdFile) } catch {}
  if (!result) {
    throw new Error(`等待结果超时（任务可能未运行、被系统取消，或命令超过 ${request.timeoutSec}s 仍在执行）。审计日志：${path.join(DIR, 'audit.log')}`)
  }
  try { fs.unlinkSync(resultFile) } catch {}

  return {
    ok: result.exitCode === 0,
    exitCode: result.exitCode,
    timedOut: !!result.timedOut,
    durationMs: result.durationMs,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  }
}

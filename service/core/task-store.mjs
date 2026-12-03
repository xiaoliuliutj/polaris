/**
 * Task 存储（后台执行投影）
 *
 * 当前版本：显式创建的后台任务；Task 与 Run 1:1 关联。
 * 后续可加 promote（前台转后台）与跨设备租约恢复。
 */
import fs from 'node:fs'
import path from 'node:path'
import { userDir, ensureUserDirs } from './paths.mjs'
import { readJson, writeJson, ensureDir } from './json-store.mjs'
import { newId } from '../../packages/shared/ids.mjs'

function nowIso() {
  return new Date().toISOString()
}

export class TaskStore {
  constructor(dataDir) {
    this.dataDir = dataDir
  }

  _dir(userId) {
    ensureUserDirs(this.dataDir, userId)
    const dir = path.join(userDir(this.dataDir, userId), 'tasks')
    ensureDir(dir)
    return dir
  }

  _file(userId, taskId) {
    return path.join(this._dir(userId), `${taskId}.json`)
  }

  create(userId, { prompt, brief = null, notify = true, autoResume = false } = {}) {
    const task = {
      taskId: newId('task'),
      runId: null,
      userId,
      status: 'queued',
      prompt: String(prompt || ''),
      brief,
      notify: !!notify,
      autoResume: !!autoResume,
      lease: null,
      result: null,
      error: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }
    writeJson(this._file(userId, task.taskId), task)
    return task
  }

  get(userId, taskId) {
    return readJson(this._file(userId, taskId), null)
  }

  update(userId, taskId, patch) {
    const task = this.get(userId, taskId)
    if (!task) return null
    const next = { ...task, ...patch, taskId, updatedAt: nowIso() }
    writeJson(this._file(userId, taskId), next)
    return next
  }

  list(userId, { status = null, limit = 50 } = {}) {
    const dir = this._dir(userId)
    const rows = []
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      const task = readJson(path.join(dir, file), null)
      if (!task) continue
      if (status && task.status !== status) continue
      rows.push(task)
    }
    return rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit)
  }

  listAll({ status = null } = {}) {
    const usersRoot = path.join(this.dataDir, 'users')
    if (!fs.existsSync(usersRoot)) return []
    const rows = []
    for (const entry of fs.readdirSync(usersRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(usersRoot, entry.name, 'tasks')
      if (!fs.existsSync(dir)) continue
      for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
        const task = readJson(path.join(dir, file), null)
        if (!task) continue
        if (status && task.status !== status) continue
        rows.push(task)
      }
    }
    return rows
  }

  /** 服务重启时把残留 running/queued 的任务标中断。 */
  scanInterrupted() {
    const usersRoot = path.join(this.dataDir, 'users')
    if (!fs.existsSync(usersRoot)) return []
    const changed = []
    for (const entry of fs.readdirSync(usersRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const userId = entry.name
      const dir = path.join(usersRoot, userId, 'tasks')
      if (!fs.existsSync(dir)) continue
      for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
        const task = readJson(path.join(dir, file), null)
        if (!task || !['running', 'queued'].includes(task.status)) continue
        const next = {
          ...task,
          status: 'interrupted',
          lease: null,
          error: { code: 'SERVICE_RESTART', message: '服务重启，任务中断' },
          updatedAt: nowIso(),
        }
        writeJson(path.join(dir, file), next)
        changed.push(next)
      }
    }
    return changed
  }
}

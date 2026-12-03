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

  create(userId, { prompt, brief = null, notify = true } = {}) {
    const task = {
      taskId: newId('task'),
      runId: null,
      userId,
      status: 'queued',
      prompt: String(prompt || ''),
      brief,
      notify: !!notify,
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
}

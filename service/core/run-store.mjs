/**
 * Run / Step 存储（任务系统 R1 的最小实现）
 *
 * Run：一次会话轮次的执行记录
 * Step：Run 内的可恢复步骤（llm / tool / approval / exec）
 *
 * 存储：
 *   data/users/<uid>/runs/<runId>.json
 *   data/users/<uid>/runs/<runId>.events.jsonl
 */
import fs from 'node:fs'
import path from 'node:path'
import { userDir, ensureUserDirs } from './paths.mjs'
import { readJson, writeJson, appendJsonl, readJsonl, ensureDir } from './json-store.mjs'
import { newId } from '../../packages/shared/ids.mjs'

const TERMINAL = new Set(['completed', 'failed', 'cancelled'])

function nowIso() {
  return new Date().toISOString()
}

export class RunStore {
  constructor(dataDir) {
    this.dataDir = dataDir
  }

  _dir(userId) {
    ensureUserDirs(this.dataDir, userId)
    const dir = path.join(userDir(this.dataDir, userId), 'runs')
    ensureDir(dir)
    return dir
  }

  _file(userId, runId) {
    return path.join(this._dir(userId), `${runId}.json`)
  }

  _eventsFile(userId, runId) {
    return path.join(this._dir(userId), `${runId}.events.jsonl`)
  }

  create(userId, { sessionId = 'default', source = 'chat', instruction = '', meta = null } = {}) {
    const runId = newId('run')
    const run = {
      runId,
      userId,
      sessionId,
      status: 'running',
      source,
      instruction: String(instruction || '').slice(0, 2000),
      startedAt: nowIso(),
      finishedAt: null,
      lastStepAt: null,
      stepCount: 0,
      error: null,
      meta,
    }
    writeJson(this._file(userId, runId), run)
    this.event(userId, runId, { type: 'run.created', status: run.status })
    return run
  }

  get(userId, runId) {
    return readJson(this._file(userId, runId), null)
  }

  update(userId, runId, patch) {
    const run = this.get(userId, runId)
    if (!run) return null
    const next = { ...run, ...patch, runId }
    writeJson(this._file(userId, runId), next)
    return next
  }

  event(userId, runId, event) {
    appendJsonl(this._eventsFile(userId, runId), { ts: nowIso(), ...event })
  }

  addStep(userId, runId, step) {
    const run = this.get(userId, runId)
    if (!run) return null
    const seq = (run.stepCount || 0) + 1
    const record = {
      stepId: newId('step'),
      seq,
      type: step.type || 'tool',
      name: step.name || '',
      status: step.status || 'running',
      startedAt: step.startedAt || nowIso(),
      finishedAt: null,
      resultSummary: null,
      idempotent: !!step.idempotent,
    }
    writeJson(this._file(userId, runId), {
      ...run,
      stepCount: seq,
      lastStepAt: record.startedAt,
    })
    appendJsonl(this._eventsFile(userId, runId), { ts: nowIso(), type: 'step.start', step: record })
    return record
  }

  finishStep(userId, runId, stepId, patch = {}) {
    const run = this.get(userId, runId)
    if (!run) return null
    const record = {
      stepId,
      status: patch.status || 'ok',
      finishedAt: nowIso(),
      resultSummary: patch.resultSummary ? String(patch.resultSummary).slice(0, 2000) : null,
    }
    appendJsonl(this._eventsFile(userId, runId), { ts: nowIso(), type: 'step.finish', step: record })
    return record
  }

  finish(userId, runId, status, { error = null } = {}) {
    const run = this.get(userId, runId)
    if (!run) return null
    if (TERMINAL.has(run.status)) return run
    const next = {
      ...run,
      status,
      finishedAt: nowIso(),
      error: error || null,
    }
    writeJson(this._file(userId, runId), next)
    this.event(userId, runId, { type: `run.${status}`, error })
    return next
  }

  list(userId, { status = null, limit = 50 } = {}) {
    const dir = this._dir(userId)
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'))
    const runs = []
    for (const file of files) {
      const run = readJson(path.join(dir, file), null)
      if (!run) continue
      if (status && run.status !== status) continue
      runs.push(run)
    }
    return runs.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0, Math.min(limit, 500))
  }

  events(userId, runId, limit = 500) {
    return readJsonl(this._eventsFile(userId, runId)).slice(-limit)
  }

  /** 服务启动时把残留 running 标为 interrupted；前台 Run 不自动续跑。 */
  scanInterrupted() {
    const usersRoot = path.join(this.dataDir, 'users')
    if (!fs.existsSync(usersRoot)) return []
    const changed = []
    for (const entry of fs.readdirSync(usersRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const userId = entry.name
      const dir = path.join(usersRoot, userId, 'runs')
      if (!fs.existsSync(dir)) continue
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.json')) continue
        const run = readJson(path.join(dir, file), null)
        if (!run || run.status !== 'running') continue
        const next = { ...run, status: 'interrupted', finishedAt: nowIso(), error: 'SERVICE_RESTART' }
        writeJson(path.join(dir, file), next)
        const events = path.join(dir, file.replace(/\.json$/, '.events.jsonl'))
        appendJsonl(events, { ts: nowIso(), type: 'run.interrupted', error: 'SERVICE_RESTART' })
        changed.push(next)
      }
    }
    return changed
  }
}

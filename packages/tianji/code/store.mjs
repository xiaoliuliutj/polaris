/**
 * PC 代码 worker 状态持久化（data-pc/）
 *
 *   agents.json / decisions.json / questions.json
 *   tasks/<taskId>.json   epics/<epicId>.json
 *   events/<taskId>.jsonl  ledger/YYYY-MM-DD.jsonl
 *   meta.json（deployedCommit 等）
 *
 * 写入统一“临时文件 + rename”原子替换；启动时从磁盘恢复任务/Epic。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); return dir }

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

export function writeJson(file, value) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
  return value
}

export class CodeStore {
  constructor(stateDir) {
    this.dir = path.resolve(stateDir)
    ensureDir(this.dir)
    ensureDir(path.join(this.dir, 'tasks'))
    ensureDir(path.join(this.dir, 'epics'))
    ensureDir(path.join(this.dir, 'events'))
    ensureDir(path.join(this.dir, 'ledger'))
    this.agents = readJson(path.join(this.dir, 'agents.json'), {}) || {}
    this.decisions = readJson(path.join(this.dir, 'decisions.json'), {}) || {}
    this.questions = readJson(path.join(this.dir, 'questions.json'), {}) || {}
    this.meta = readJson(path.join(this.dir, 'meta.json'), {}) || {}
    this.tasks = new Map()
    this.epics = new Map()
    this._loadDir(path.join(this.dir, 'tasks'), this.tasks)
    this._loadDir(path.join(this.dir, 'epics'), this.epics)
  }

  _loadDir(dir, map) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const obj = readJson(path.join(dir, name), null)
      if (obj && obj.taskId) map.set(obj.taskId, obj)
      else if (obj && obj.epicId) map.set(obj.epicId, obj)
    }
  }

  saveAgents() { writeJson(path.join(this.dir, 'agents.json'), this.agents) }
  saveDecisions() { writeJson(path.join(this.dir, 'decisions.json'), this.decisions) }
  saveQuestions() { writeJson(path.join(this.dir, 'questions.json'), this.questions) }
  saveMeta() { writeJson(path.join(this.dir, 'meta.json'), this.meta) }

  getCommandResult(commandId) { return this.meta.commands?.[commandId] || null }

  saveCommandResult(commandId, result) {
    if (!commandId) return result
    this.meta.commands = this.meta.commands || {}
    this.meta.commands[commandId] = result
    this.saveMeta()
    return result
  }

  saveTask(task) {
    this.tasks.set(task.taskId, task)
    writeJson(path.join(this.dir, 'tasks', `${task.taskId}.json`), task)
    return task
  }

  saveEpic(epic) {
    this.epics.set(epic.epicId, epic)
    writeJson(path.join(this.dir, 'epics', `${epic.epicId}.json`), epic)
    return epic
  }

  getTask(taskId) { return this.tasks.get(taskId) || null }
  getEpic(epicId) { return this.epics.get(epicId) || null }

  listTasks() { return [...this.tasks.values()] }
  listEpics() { return [...this.epics.values()] }
  listAgents() { return Object.values(this.agents) }

  ensureAgent(agentId, { topic = agentId, modules = [] } = {}) {
    if (!this.agents[agentId]) {
      this.agents[agentId] = {
        agentId,
        topic,
        modules: Array.isArray(modules) ? modules : [],
        plannerThreadId: null,
        devThreadId: null,
        testerThreadId: null,
        status: 'idle',
        notes: '',
        currentTaskId: null,
        createdAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
      }
      this.saveAgents()
    }
    return this.agents[agentId]
  }

  updateAgent(agentId, patch = {}) {
    const a = this.agents[agentId] || this.ensureAgent(agentId)
    Object.assign(a, patch)
    this.saveAgents()
    return a
  }

  appendEvent(taskId, entry) {
    try {
      const line = JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n'
      fs.appendFileSync(path.join(this.dir, 'events', `${taskId}.jsonl`), line, 'utf8')
    } catch {}
  }

  appendLedger(entry) {
    try {
      const day = new Date().toISOString().slice(0, 10)
      fs.appendFileSync(path.join(this.dir, 'ledger', `${day}.jsonl`), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', 'utf8')
    } catch {}
  }

  // 决策登记表：{ [key]: { key, value, source, date, decidedBy, taskId, rationale } }
  getDecision(key) { return this.decisions[key] || null }
  listDecisions() { return this.decisions }
  recordDecision({ key, value, source = 'user', decidedBy = 'user', taskId = null, rationale = '' }) {
    if (!key) return null
    const existing = this.decisions[key]
    if (existing && JSON.stringify(existing.value) === JSON.stringify(value)) return existing
    const d = { key, value, source, decidedBy, taskId, rationale: String(rationale || '').slice(0, 500), date: new Date().toISOString() }
    this.decisions[key] = d
    this.saveDecisions()
    return d
  }

  // 问题
  createQuestion(q) {
    const questionId = q.questionId || `q_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`
    const rec = { questionId, status: 'pending', createdAt: new Date().toISOString(), answer: null, answeredAt: null, ...q, questionId }
    this.questions[questionId] = rec
    this.saveQuestions()
    return rec
  }
  answerQuestion(questionId, answer) {
    const q = this.questions[questionId]
    if (!q) return null
    q.status = 'answered'
    q.answer = String(answer ?? '')
    q.answeredAt = new Date().toISOString()
    this.saveQuestions()
    return q
  }
  listPendingQuestions() {
    return Object.values(this.questions).filter((q) => q.status === 'pending')
  }
}

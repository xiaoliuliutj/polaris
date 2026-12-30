/**
 * CodeBridge：云端代码控制面（PC 代码 worker 的云端半边）
 *
 * 职责：
 *   - 在设备通道（/ws/device）上与 PC worker 收发 code.* 消息（统一信封 { v:1, id, type, ts, payload }）
 *   - 维护云端账本投影：任务 / Epic / 功能组 / 问题 / 命令 / 心跳 / 最近结果卡
 *   - 给主会话提供工具能力：requestTask / command / answer / status
 *   - 结果、问题、上线结果 → 唤醒主会话（conversation.runTurn）用主会话人设转述给主人
 *   - 用户明确指令 push 成功且同句包含 deploy → 触发云上 self.update mode=git（PC 只做 merge/push）
 *
 * 所有状态持久化在 data/code/<userId>/state.json（原子写）；PC 是任务事实所有者，云端是投影。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { newId } from '../../packages/shared/ids.mjs'
import { CODE_CAP } from '../../packages/shared/protocol.mjs'
import { readJson, writeJson } from './json-store.mjs'
import { userDir } from './paths.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const MAX_TIMELINE = 200
const MAX_LEDGER = 300
const MAX_OUTBOX = 200
const ACTIVE_STATUSES = new Set(['queued', 'triaging', 'planning', 'running', 'verifying', 'waiting_user'])
const WAKE_STATUSES = new Set(['ready', 'done', 'answered', 'failed', 'cancelled', 'blocked'])
const COMMAND_ACTIONS = new Set(['interrupt', 'cancel', 'merge', 'push', 'deploy'])

function nowIso() { return new Date().toISOString() }

function emptyState(userId) {
  return {
    userId,
    tasks: {},
    epics: {},
    agents: {},
    questions: {},
    commands: {},
    timeline: [],
    ledger: [],
    outbox: [],
    deployedCommit: null,
    heartbeat: null,
    deploying: null,
    notified: {},
    updatedAt: nowIso(),
  }
}

export class CodeBridge {
  constructor({ config, dataDir, events = null, deliveryStore = null, fileStore = null, sessionStore = null, getConversation = null, devices = null, selfUpdate = null, healthCheck = null, log = console } = {}) {
    this.config = config
    this.dataDir = dataDir
    this.events = events
    this.deliveryStore = deliveryStore
    this.fileStore = fileStore
    this.sessionStore = sessionStore
    this.getConversation = typeof getConversation === 'function' ? getConversation : () => null
    this.devices = devices
    this.selfUpdate = selfUpdate
    this.healthCheck = typeof healthCheck === 'function' ? healthCheck : null
    this.log = log
    this.cache = new Map()
    this.onTaskResult = null
    this._suppressWake = false
  }

  get enabled() {
    return this.config?.code?.enabled === true
  }

  setOnTaskResult(fn) {
    this.onTaskResult = typeof fn === 'function' ? fn : null
  }

  _stateFile(userId) {
    return path.join(this.dataDir, 'code', userId, 'state.json')
  }

  _load(userId) {
    if (this.cache.has(userId)) return this.cache.get(userId)
    const raw = readJson(this._stateFile(userId), null)
    const state = raw && typeof raw === 'object' ? { ...emptyState(userId), ...raw } : emptyState(userId)
    // 服务重启后残留的 deploying 标记：若 pid 不是当前进程，按 expectedCommit 校验后收尾并安排通知
    if (state.deploying && state.deploying.pid && state.deploying.pid !== process.pid) {
      const deploying = state.deploying
      const cur = state.commands?.[deploying.commandId]
      const commit = this._manifestCommit()
      const health = this._healthStatus()
      const healthCommit = this._extractHealthCommit(health)
      const ok = !!deploying.expectedCommit && !!commit && commit === deploying.expectedCommit
        && health?.ok === true && !!healthCommit && healthCommit === deploying.expectedCommit
      if (cur) {
        cur.status = ok ? 'deployed' : 'failed'
        cur.error = ok ? null : `deploy commit mismatch: expected ${deploying.expectedCommit || '(missing)'}, manifest ${commit || '(missing)'}, health ${healthCommit || '(missing)'}`
        cur.updatedAt = nowIso()
      }
      state._deployBootNotify = { commandId: deploying.commandId || null, expectedCommit: deploying.expectedCommit || null, commit, healthCommit, ok, error: cur?.error || null, at: nowIso() }
      state.deploying = null
      if (ok) state.deployedCommit = commit
      writeJson(this._stateFile(userId), state)
    }
    this.cache.set(userId, state)
    return state
  }

  _save(userId) {
    const state = this._load(userId)
    state.updatedAt = nowIso()
    try { writeJson(this._stateFile(userId), state) } catch (err) { this.log?.error?.('[code-bridge] save failed', err?.message || err) }
    return state
  }

  _manifestCommit() {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'))
      return manifest?.gitCommit || null
    } catch { return null }
  }

  _extractHealthCommit(health) {
    const commit = health?.body?.commit || health?.commit
    return typeof commit === 'string' && commit.trim() ? commit.trim() : null
  }

  _healthStatus() {
    if (!this.healthCheck) return null
    const health = this.healthCheck()
    return health && typeof health === 'object' ? health : null
  }

  /** 服务启动后调用：补发“上线完成”唤醒（部署重启会中断 _triggerDeploy 的 await） */
  notifyBootDeploy() {
    let dirs = []
    try { dirs = fs.readdirSync(path.join(this.dataDir, 'code'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) } catch {}
    for (const userId of dirs) {
      const state = this._load(userId)
      if (!state._deployBootNotify) continue
      const { commit, healthCommit, ok, error, expectedCommit } = state._deployBootNotify
      delete state._deployBootNotify
      this._save(userId)
      this._emit(userId, 'code.deploy', { status: ok ? 'ok' : 'failed', commit, healthCommit, expectedCommit, error, at: nowIso() })
      if (ok && this.config?.code?.wakeMain !== false) {
        this._wakeMain(userId, `【代码上线完成】云端已部署最新 main（commit：${commit || '未知'}），服务已通过健康检查。用你的人设/口吻告诉主人已上线。`)
      } else if (!ok && this.config?.code?.wakeMain !== false) {
        this._wakeMain(userId, `【代码上线失败】${error || 'deploy commit mismatch'}。用你的人设/口吻告诉主人失败原因。`)
      }
    }
  }

  /** 当前 release 的 commit（由 manifest.json 的 gitCommit 提供；未更新核心时退回 state） */
  deployedCommit(userId) {
    const mc = this._manifestCommit()
    if (mc) return mc
    return userId ? this._load(userId).deployedCommit || null : null
  }

  _codeDevice(userId) {
    const map = this.devices?.devices
    if (!map || typeof map.values !== 'function') return null
    for (const d of map.values()) {
      if (d.userId === userId && d.online && Array.isArray(d.caps) && d.caps.includes(CODE_CAP)) return d
    }
    return null
  }

  online(userId) {
    return !!this._codeDevice(userId)
  }

  _send(userId, type, payload, { queue = true } = {}) {
    const state = this._load(userId)
    const id = newId('code')
    const msg = { v: 1, id, type, ts: Date.now(), payload }
    const device = this._codeDevice(userId)
    if (device?.ws) {
      try {
        device.ws.send(JSON.stringify(msg))
        return { id, sent: true }
      } catch {}
    }
    if (queue) {
      state.outbox = state.outbox || []
      state.outbox.push({ id, type, payload, createdAt: nowIso() })
      if (state.outbox.length > MAX_OUTBOX) state.outbox.splice(0, state.outbox.length - MAX_OUTBOX)
      this._save(userId)
    }
    return { id, sent: false }
  }

  flushOutbox(userId) {
    const state = this._load(userId)
    if (!state.outbox?.length) return 0
    const device = this._codeDevice(userId)
    if (!device?.ws) return 0
    let sent = 0
    while (state.outbox.length) {
      const item = state.outbox[0]
      try {
        device.ws.send(JSON.stringify({ v: 1, id: item.id, type: item.type, ts: Date.now(), payload: item.payload }))
        state.outbox.shift()
        sent += 1
      } catch {
        break
      }
    }
    if (sent) this._save(userId)
    return sent
  }

  /* ---------------- 主会话/工具入口 ---------------- */

  requestTask(userId, { kind = 'change', requirement = '', context = '', source = 'manual', priority = 0, fileId = null, targetPath = null } = {}) {
    const k = ['change', 'query', 'computer'].includes(kind) ? kind : 'change'
    const text = String(requirement || '').trim()
    if (!text) throw new Error('requirement 不能为空')
    if (fileId || targetPath) {
      if (k !== 'computer') throw new Error('文件投送仅支持 computer 任务')
      if (typeof fileId !== 'string' || !fileId || typeof targetPath !== 'string' || !targetPath.trim()) throw new Error('文件投送需要 fileId 和明确的 targetPath')
      const entry = this.fileStore?.get(userId, fileId)
      if (!entry || entry.box !== 'outbox') throw new Error('outbox 文件不存在或无权访问')
      if (!this.online(userId)) throw new Error('PC 设备离线')
      return (async () => {
        const buffer = fs.readFileSync(entry.path)
        const device = this._codeDevice(userId)
        const result = await this.devices.call(userId, 'fs.write', { path: targetPath, content: buffer.toString('base64'), encoding: 'base64' }, { target: device.id, timeoutMs: 120000 })
        const expectedHash = crypto.createHash('sha256').update(buffer).digest('hex')
        if (result?.bytes !== buffer.length || result?.hash !== expectedHash || !result?.path) throw new Error('PC fs.write 未确认完整写入')
        if (!this.fileStore.archiveOutbound(userId, fileId)) throw new Error('PC 写入成功，但 outbox 文件归档失败')
        const taskId = newId('ct')
        const card = { taskId, kind: 'computer', status: 'done', summary: `已投送 ${entry.name} 至 ${result.path}`, answer: `目标路径：${result.path}\n写入字节：${result.bytes}\nSHA-256：${result.hash}`, fileId, targetPath: result.path, bytes: result.bytes, hash: result.hash }
        const state = this._load(userId)
        state.tasks[taskId] = { taskId, kind: 'computer', requirement: text.slice(0, 8000), context: String(context || '').slice(0, 8000), source, priority: Number(priority) || 0, status: 'done', agentId: null, epicId: null, createdAt: nowIso(), updatedAt: nowIso(), timeline: [], resultCard: card, commit: null, branch: null }
        this._save(userId)
        this._applyTaskResult(userId, { taskId, resultCard: card })
        return { taskId, sent: true, status: 'done', pcOnline: true, delivery: card }
      })()
    }
    const state = this._load(userId)
    const taskId = newId('ct')
    const now = nowIso()
    const task = {
      taskId,
      kind: k,
      requirement: text.slice(0, 8000),
      context: String(context || '').slice(0, 8000),
      source: source || 'manual',
      priority: Number(priority) || 0,
      status: 'queued',
      agentId: null,
      epicId: null,
      createdAt: now,
      updatedAt: now,
      timeline: [{ seq: 1, ts: now, event: 'created', data: { kind: k, status: 'queued' } }],
      resultCard: null,
      commit: null,
      branch: null,
    }
    state.tasks[taskId] = task
    this._save(userId)
    const res = this._send(userId, 'code.task.request', {
      taskId,
      kind: k,
      requirement: task.requirement,
      context: task.context,
      fileId: null,
      targetPath: null,
      source: task.source,
      priority: task.priority,
      baseCommit: this.deployedCommit(userId),
      createdAt: now,
    })
    this._emit(userId, 'code.task', { task: this._taskSummary(task) })
    return { taskId, sent: res.sent, status: 'queued', pcOnline: this.online(userId) }
  }

  command(userId, { taskId = null, epicId = null, agentId = null, actions = [], note = '' } = {}) {
    const list = (Array.isArray(actions) ? actions : [actions]).map((a) => String(a || '').trim()).filter(Boolean)
    const invalid = list.filter((a) => !COMMAND_ACTIONS.has(a))
    if (invalid.length) throw new Error(`不支持的动作：${invalid.join(',')}（可选 interrupt / cancel / merge / push / deploy）`)
    if (!list.length) throw new Error('actions 不能为空')
    const state = this._load(userId)
    const commandId = newId('cc')
    const wantsDeploy = list.includes('deploy')
    const pcActions = list.filter((a) => a !== 'deploy')
    const command = {
      commandId,
      taskId: taskId || null,
      epicId: epicId || null,
      agentId: agentId || null,
      actions: pcActions,
      wantsDeploy,
      note: String(note || '').slice(0, 500),
      status: 'pending',
      ok: null,
      error: null,
      data: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }
    state.commands[commandId] = command
    this._save(userId)
    let sent = false
    if (pcActions.length) {
      sent = this._dispatchCommand(userId, command)
    }
    // 只要求 deploy（没有 merge/push）：直接由云端触发上线
    if (wantsDeploy && !pcActions.length) {
      command.status = 'failed'
      command.error = '缺少成功 push 的 expectedCommit'
      this._save(userId)
      this._emit(userId, 'code.command', { command: this._commandSummary(command) })
    }
    this._emit(userId, 'code.command', { command: this._commandSummary(command) })
    return { commandId, sent, actions: list, deployQueued: wantsDeploy, pcOnline: this.online(userId) }
  }

  answer(userId, { questionId = '', answer = '' } = {}) {
    const state = this._load(userId)
    const q = state.questions[String(questionId || '')]
    if (!q) return { ok: false, error: '问题不存在或已过期' }
    if (q.status === 'answered') return { ok: true, already: true }
    q.status = 'answered'
    q.answer = String(answer ?? '').slice(0, 4000)
    q.answeredAt = nowIso()
    this._save(userId)
    const res = this._send(userId, 'code.answer', { questionId: q.questionId, answer: q.answer, taskId: q.taskId || null })
    this._emit(userId, 'code.question', { question: this._questionSummary(q) })
    return { ok: true, sent: res.sent, questionId: q.questionId }
  }

  status(userId) {
    const state = this._load(userId)
    const tasks = Object.values(state.tasks)
    const active = tasks.filter((t) => ACTIVE_STATUSES.has(t.status) || t.status === 'ready' || t.status === 'waiting_user')
      .sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)))
      .map((t) => ({
        taskId: t.taskId,
        kind: t.kind,
        status: t.status,
        agentId: t.agentId,
        epicId: t.epicId,
        requirement: String(t.requirement || '').slice(0, 80),
        source: t.source,
        updatedAt: t.updatedAt,
        commit: t.commit || null,
      }))
    const recentResults = tasks
      .filter((t) => t.resultCard)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, 5)
      .map((t) => ({ taskId: t.taskId, kind: t.kind, status: t.status, summary: String(t.resultCard?.summary || '').slice(0, 200), commit: t.commit || t.resultCard?.commit || null }))
    return {
      pcOnline: this.online(userId),
      deployedCommit: this.deployedCommit(userId),
      heartbeat: state.heartbeat ? {
        at: state.heartbeat.at || null,
        activeCodex: state.heartbeat.activeCodex ?? null,
        queueLen: state.heartbeat.queueLen ?? null,
        managerStatus: state.heartbeat.managerStatus || null,
        computerUseStatus: state.heartbeat.computerUseStatus || null,
        repoHead: state.heartbeat.repoHead || null,
        originMain: state.heartbeat.originMain || null,
      } : null,
      activeTasks: active,
      agents: Object.values(state.agents).map((a) => ({
        agentId: a.agentId, topic: a.topic || a.agentId, status: a.status || 'idle',
        currentTaskId: a.currentTaskId || null, lastActiveAt: a.lastActiveAt || null,
      })),
      pendingQuestions: Object.values(state.questions).filter((q) => q.status === 'pending').map((q) => this._questionSummary(q)),
      recentResults,
      deploying: state.deploying || null,
    }
  }

  /* ---------------- 设备通道入口 ---------------- */

  onDeviceHello(userId, deviceId, caps = []) {
    if (!Array.isArray(caps) || !caps.includes(CODE_CAP)) return
    this.flushOutbox(userId)
    for (const command of Object.values(this._load(userId).commands || {})) {
      if (['pending', 'sent'].includes(command.status) && command.actions?.length) this._dispatchCommand(userId, command)
    }
    this._send(userId, 'code.snapshot.request', {}, { queue: false })
  }

  _dispatchCommand(userId, command) {
    const device = this._codeDevice(userId)
    if (!device?.ws) return false
    const msg = { v: 1, id: newId('code'), type: 'code.command', ts: Date.now(), payload: {
      commandId: command.commandId, taskId: command.taskId, epicId: command.epicId,
      agentId: command.agentId, actions: command.actions, note: command.note,
    } }
    try {
      device.ws.send(JSON.stringify(msg))
      command.sent = true
      command.lastSentAt = nowIso()
      this._save(userId)
      return true
    } catch {
      command.sent = false
      this._save(userId)
      return false
    }
  }

  handleDeviceMessage({ userId, deviceId, msg } = {}) {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('code.')) return false
    const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : msg
    switch (msg.type) {
      case 'code.snapshot': this._applySnapshot(userId, payload); break
      case 'code.task.event': this._applyTaskEvent(userId, payload); break
      case 'code.task.result': this._applyTaskResult(userId, payload); break
      case 'code.task.question': this._applyQuestion(userId, payload); break
      case 'code.command.result': this._applyCommandResult(userId, payload); break
      case 'code.heartbeat': this._applyHeartbeat(userId, payload); break
      default: return false
    }
    return true
  }

  /* ---------------- 消息处理 ---------------- */

  _ensureTask(state, { taskId, epicId = null, agentId = null, kind = 'change', source = 'manual', requirement = '' }) {
    if (!taskId) return null
    let task = state.tasks[taskId]
    if (!task) {
      task = {
        taskId, kind, requirement, context: '', source, priority: 0,
        status: 'queued', agentId: agentId || null, epicId: epicId || null,
        createdAt: nowIso(), updatedAt: nowIso(), timeline: [], resultCard: null, commit: null, branch: null,
      }
      state.tasks[taskId] = task
    }
    if (agentId) task.agentId = agentId
    if (epicId) task.epicId = epicId
    return task
  }

  _applySnapshot(userId, payload = {}) {
    const state = this._load(userId)
    if (payload.agents && typeof payload.agents === 'object') {
      const agents = {}
      for (const [id, a] of Object.entries(payload.agents)) agents[id] = { ...a, agentId: a.agentId || id }
      state.agents = agents
    }
    if (payload.epics && typeof payload.epics === 'object') state.epics = { ...payload.epics }
    if (payload.questions && typeof payload.questions === 'object') {
      for (const [id, q] of Object.entries(payload.questions)) {
        if (!state.questions[id]) state.questions[id] = q
        else if (q.status === 'answered' && state.questions[id].status !== 'answered') state.questions[id] = q
      }
    }
    if (payload.tasks && typeof payload.tasks === 'object') {
      for (const [id, t] of Object.entries(payload.tasks)) {
        const task = this._ensureTask(state, {
          taskId: id, epicId: t.epicId || null, agentId: t.agentId || null,
          kind: t.kind || 'change', source: t.source || 'manual', requirement: t.requirement || '',
        })
        if (t.status) task.status = t.status
        if (t.commit !== undefined) task.commit = t.commit
        if (t.branch !== undefined) task.branch = t.branch
        if (t.resultCard) task.resultCard = t.resultCard
        if (t.updatedAt) task.updatedAt = t.updatedAt
      }
    }
    if (payload.deployedCommit) state.deployedCommit = payload.deployedCommit
    if (payload.heartbeat) state.heartbeat = { ...payload.heartbeat, at: payload.heartbeat.at || nowIso() }
    this._save(userId)
    this._emit(userId, 'code.snapshot', { summary: this.status(userId) })
  }

  _applyTaskEvent(userId, payload = {}) {
    const state = this._load(userId)
    const task = this._ensureTask(state, payload)
    if (!task) return
    const thing = payload.data && typeof payload.data === 'object' ? payload.data : {}
    if (typeof thing.status === 'string') task.status = thing.status
    if (typeof thing.agentId === 'string') task.agentId = thing.agentId
    if (typeof thing.epicId === 'string') task.epicId = thing.epicId
    task.updatedAt = nowIso()
    task.timeline = task.timeline || []
    task.timeline.push({
      seq: payload.seq ?? (task.timeline.length + 1),
      ts: payload.ts || Date.now(),
      event: payload.event || 'event',
      data: thing,
    })
    if (task.timeline.length > MAX_TIMELINE) task.timeline.splice(0, task.timeline.length - MAX_TIMELINE)
    this._save(userId)
    this._emit(userId, 'code.task', { task: this._taskSummary(task), event: { event: payload.event || 'event', data: thing, ts: payload.ts || Date.now() } })
  }

  _applyTaskResult(userId, payload = {}) {
    const state = this._load(userId)
    const card = payload.resultCard && typeof payload.resultCard === 'object' ? payload.resultCard : {}
    const task = this._ensureTask(state, { ...payload, taskId: payload.taskId || card.taskId })
    if (!task) return
    const isSubtask = payload.subtask === true
    if (isSubtask) task.isSubtask = true
    const status = String(card.status || payload.status || task.status || 'done')
    task.status = status
    task.resultCard = card
    if (card.commit) task.commit = card.commit
    if (card.branch) task.branch = card.branch
    if (payload.epicId) task.epicId = payload.epicId
    if (payload.agentId) task.agentId = payload.agentId
    task.updatedAt = nowIso()
    state.ledger = state.ledger || []
    state.ledger.push({ ts: nowIso(), taskId: task.taskId, epicId: task.epicId || null, status, summary: String(card.summary || card.answer || '').slice(0, 500), commit: task.commit || null })
    if (state.ledger.length > MAX_LEDGER) state.ledger.splice(0, state.ledger.length - MAX_LEDGER)
    this._save(userId)
    this._emit(userId, 'code.task', { task: this._taskSummary(task), result: card })
    if (!isSubtask) {
      try { this.onTaskResult?.(userId, task, card) } catch (err) { this.log?.error?.('[code-bridge] onTaskResult failed', err?.message || err) }
      if (this.config?.code?.wakeMain !== false && WAKE_STATUSES.has(status)) this._wakeResult(userId, task, card)
    }
  }

  _applyQuestion(userId, payload = {}) {
    const state = this._load(userId)
    const questionId = payload.questionId || newId('cq')
    const q = {
      questionId,
      taskId: payload.taskId || null,
      epicId: payload.epicId || null,
      kind: payload.kind || 'clarify',
      question: String(payload.question || '').slice(0, 4000),
      options: Array.isArray(payload.options) ? payload.options.slice(0, 10).map((x) => String(x).slice(0, 300)) : [],
      context: String(payload.context || '').slice(0, 4000),
      status: 'pending',
      answer: null,
      createdAt: payload.createdAt || nowIso(),
      answeredAt: null,
    }
    state.questions[questionId] = q
    if (q.taskId) {
      const t = state.tasks[q.taskId]
      if (t) { t.status = 'waiting_user'; t.updatedAt = nowIso() }
    }
    this._save(userId)
    this._emit(userId, 'code.question', { question: this._questionSummary(q) })
    if (this.config?.code?.wakeMain !== false) {
      const lines = [
        '【PC 代码代理提问｜需要主人拍板】',
        `问题编号：${questionId}${q.taskId ? `（任务 ${q.taskId}）` : ''}；类型：${q.kind}`,
        `问题：${q.question}`,
        q.options.length ? `可选：${q.options.join(' / ')}` : '',
        q.context ? `背景：${q.context}` : '',
        '处理：用你的人设/口吻把问题转述给主人并请主人决定；得到主人明确回答后，调用 pc.code_answer(questionId, answer) 回传。不要自己替主人决定。',
      ].filter(Boolean)
      this._wakeMain(userId, lines.join('\n'))
    }
  }

  _applyCommandResult(userId, payload = {}) {
    const state = this._load(userId)
    const id = payload.commandId
    const cmd = id && state.commands[id]
    if (!cmd || !['pending', 'sent'].includes(cmd.status)) return
    const data = payload.data && typeof payload.data === 'object' ? payload.data : null
    const results = Array.isArray(data?.actions) ? data.actions : null
    const pushResult = results?.find((x) => x?.action === 'push')
    const expectedCommit = pushResult?.ok === true && typeof pushResult.commit === 'string' && pushResult.commit.trim() ? pushResult.commit.trim() : null
    const actionsOk = Array.isArray(results) && results.length === cmd.actions.length
      && cmd.actions.every((action, index) => results[index]?.action === action && results[index]?.ok === true)
    cmd.ok = payload.ok === true
    cmd.error = payload.error ? String(payload.error).slice(0, 1000) : null
    cmd.data = data
    cmd.status = cmd.ok ? 'ok' : 'failed'
    cmd.updatedAt = nowIso()
    state.commands[id] = cmd
    this._save(userId)
    this._emit(userId, 'code.command', { command: this._commandSummary(cmd) })
    const pushedOk = cmd.ok && actionsOk && (cmd.actions || []).includes('push') && pushResult?.ok === true && !!expectedCommit
    if (pushedOk && cmd.wantsDeploy) {
      cmd.status = 'deploying'
      cmd.expectedCommit = expectedCommit
      this._save(userId)
      this._triggerDeploy(userId, { commandId: id, taskId: cmd.taskId, expectedCommit })
      return
    }
    if (cmd.wantsDeploy && !pushedOk) {
      cmd.status = 'failed'
      if (!cmd.error) cmd.error = 'push 未成功或缺少 expectedCommit，未触发部署'
      this._save(userId)
    }
    if (this.config?.code?.wakeMain !== false) {
      const actionLabels = { interrupt: '打断', cancel: '取消', merge: '合并', push: '推送' }
      const labels = (cmd.actions || []).map((a) => actionLabels[a] || a).join('、') || '指令'
      const commit = cmd.data?.commit || cmd.data?.actions?.find?.((x) => x?.commit)?.commit
      const text = cmd.ok
        ? `【PC 代码代理指令完成】${labels}成功${commit ? `，commit：${commit}` : ''}${cmd.wantsDeploy ? '（上线由云端执行，稍后汇报）' : ''}。用你的人设/口吻告诉主人。`
        : `【PC 代码代理指令失败】${labels}失败：${cmd.error || '未知原因'}。用你的人设/口吻把原因和下一步告诉主人。`
      this._wakeMain(userId, text)
    }
  }

  _applyHeartbeat(userId, payload = {}) {
    const state = this._load(userId)
    state.heartbeat = {
      repoHead: payload.repoHead || null,
      originMain: payload.originMain || null,
      dirty: !!payload.dirty,
      deployedCommit: payload.deployedCommit || null,
      activeCodex: Number(payload.activeCodex) || 0,
      queueLen: Number(payload.queueLen) || 0,
      freeMem: payload.freeMem ?? null,
      managerStatus: payload.managerStatus || null,
      computerUseStatus: payload.computerUseStatus || null,
      version: payload.version || null,
      at: nowIso(),
    }
    this._save(userId)
    this._emit(userId, 'code.heartbeat', { heartbeat: state.heartbeat })
    this._send(userId, 'code.heartbeat.ack', { deployedCommit: this.deployedCommit(userId), now: Date.now() }, { queue: false })
  }

  /* ---------------- 上线（云端执行） ---------------- */

  async _triggerDeploy(userId, { commandId = null, taskId = null, expectedCommit = null } = {}) {
    const state = this._load(userId)
    if (state.deploying) return
    if (!expectedCommit) throw new Error('缺少成功 push 的 expectedCommit')
    state.deploying = { startedAt: nowIso(), commandId, taskId, expectedCommit, pid: process.pid }
    this._save(userId)
    this._emit(userId, 'code.deploy', { status: 'deploying', at: nowIso() })
    try {
      if (!this.selfUpdate?.requestUpdate) throw new Error('self-update 不可用')
      const res = await this.selfUpdate.requestUpdate({
        action: 'deploy',
        mode: 'git',
        ref: this.config?.code?.deployRef || 'main',
        by: userId,
      })
      if (res?.ok === false) throw new Error(res?.error || '部署失败')
      if (!res?.commit || res.commit !== expectedCommit) throw new Error(`self-update commit 不匹配：expected ${expectedCommit}，actual ${res?.commit || '(missing)'}`)
      const health = res?.health
      if (health?.ok !== true) throw new Error('部署 health 检查失败')
      const healthCommit = this._extractHealthCommit(health)
      if (!healthCommit || healthCommit !== expectedCommit) throw new Error(`部署 health commit 不匹配：expected ${expectedCommit}，actual ${healthCommit || '(missing)'}`)
      const manifestCommit = this._manifestCommit()
      if (!manifestCommit || manifestCommit !== expectedCommit) throw new Error(`部署 manifest commit 不匹配：expected ${expectedCommit}，actual ${manifestCommit || '(missing)'}`)
      state.deployedCommit = manifestCommit
      state.deploying = null
      if (commandId && state.commands[commandId]) {
        state.commands[commandId].status = 'deployed'
        state.commands[commandId].updatedAt = nowIso()
      }
      this._save(userId)
      this._emit(userId, 'code.deploy', { status: 'ok', commit: state.deployedCommit, at: nowIso() })
      if (this.config?.code?.wakeMain !== false) {
        this._wakeMain(userId, `【代码上线完成】云端已部署最新 main（commit：${state.deployedCommit || '未知'}），服务已通过健康检查。用你的人设/口吻告诉主人已上线。`)
      }
    } catch (err) {
      state.deploying = null
      if (commandId && state.commands[commandId]) {
        state.commands[commandId].status = 'failed'
        state.commands[commandId].error = String(err?.message || err).slice(0, 800)
        state.commands[commandId].updatedAt = nowIso()
      }
      this._save(userId)
      this._emit(userId, 'code.deploy', { status: 'failed', error: String(err?.message || err).slice(0, 500), at: nowIso() })
      if (this.config?.code?.wakeMain !== false) {
        this._wakeMain(userId, `【代码上线失败】${String(err?.message || err).slice(0, 300)}。用你的人设/口吻告诉主人失败原因和下一步建议。`)
      }
    }
  }

  /* ---------------- 唤醒主会话 ---------------- */

  _wakeMain(userId, prompt) {
    if (this._suppressWake) return false
    const conversation = this.getConversation?.()
    if (!conversation?.runTurn) return false
    let sessionId = 'default'
    try { sessionId = this.sessionStore?.getCurrentId?.(userId) || 'default' } catch {}
    try {
      Promise.resolve(conversation.runTurn({
        userId,
        sessionId,
        text: prompt,
        messageId: null,
        sourceDevice: null,
        channel: 'scheduler',
      })).catch((err) => this.log?.error?.('[code-bridge] wake turn failed', err?.message || err))
      return true
    } catch (err) {
      this.log?.error?.('[code-bridge] wake error', err?.message || err)
      return false
    }
  }

  _wakeResult(userId, task, card) {
    const state = this._load(userId)
    const key = `${task.taskId}:${task.status}:${card.commit || card.updatedAt || ''}`
    if (state.notified?.[key]) return
    state.notified = state.notified || {}
    state.notified[key] = nowIso()
    // 只保留最近 200 条去重键
    const keys = Object.keys(state.notified)
    if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete state.notified[k]
    this._save(userId)

    const kindLabel = { change: '代码修改', query: '代码查询', computer: '电脑操作' }[task.kind] || task.kind || '代码'
    const status = task.status
    const lines = [
      `【PC 代码代理结果】${kindLabel}任务 ${task.taskId} 状态：${status}`,
      card.summary ? `摘要：${String(card.summary).slice(0, 1600)}` : '',
      card.answer ? `回答：${String(card.answer).slice(0, 3000)}` : '',
      card.commit ? `commit：${card.commit}` : '',
      Array.isArray(card.tests) && card.tests.length
        ? `测试：${card.tests.slice(0, 8).map((t) => `${t.name || t.cmd || 'test'}=${t.status || '?'}`).join('，')}`
        : '',
      Array.isArray(card.openItems) && card.openItems.length ? `未决项：${card.openItems.slice(0, 8).join('；')}` : '',
      card.error ? `失败原因：${String(card.error).slice(0, 600)}` : '',
    ].filter(Boolean)
    if (status === 'ready') {
      lines.push('处理：用你的人设/口吻告诉主人这次改动已完成并简述内容；明确询问主人是否要合并/推送/上线。只有主人明确回答后才调用 pc.code_command（actions 可为 ["merge","push","deploy"] 或其中一部分）；不要擅自合并/推送/上线。')
    } else if (status === 'answered') {
      lines.push('处理：用你的人设/口吻把上面的回答转述给主人，保留关键文件/行引用。')
    } else if (status === 'done') {
      lines.push('处理：用你的人设/口吻简要告诉主人已完成。')
    } else {
      lines.push('处理：用你的人设/口吻简要说明未完成/失败/取消的原因，以及下一步建议；不确定的地方不要编造。')
    }
    this._wakeMain(userId, lines.join('\n'))
  }

  _emit(userId, type, data) {
    try { this.events?.emit?.(userId, type, data) } catch {}
  }

  _taskSummary(task) {
    return {
      taskId: task.taskId, kind: task.kind, status: task.status, agentId: task.agentId || null, epicId: task.epicId || null,
      source: task.source, requirement: String(task.requirement || '').slice(0, 120), commit: task.commit || null,
      branch: task.branch || null, updatedAt: task.updatedAt, result: task.resultCard ? { status: task.resultCard.status, summary: String(task.resultCard.summary || '').slice(0, 300), commit: task.resultCard.commit || null } : null,
    }
  }

  _questionSummary(q) {
    return { questionId: q.questionId, taskId: q.taskId || null, epicId: q.epicId || null, kind: q.kind, question: q.question, options: q.options || [], context: q.context || '', status: q.status, answer: q.answer || null, createdAt: q.createdAt, answeredAt: q.answeredAt || null }
  }

  _commandSummary(cmd) {
    return { commandId: cmd.commandId, taskId: cmd.taskId || null, epicId: cmd.epicId || null, agentId: cmd.agentId || null, actions: cmd.actions || [], wantsDeploy: !!cmd.wantsDeploy, expectedCommit: cmd.expectedCommit || null, status: cmd.status, ok: cmd.ok, error: cmd.error || null, data: cmd.data || null, createdAt: cmd.createdAt, updatedAt: cmd.updatedAt }
  }
}

/**
 * 子代理自动驾驶员（subagent-autopilot）
 *
 * 在服务端代码层完成「事件驱动」的后续动作，不依赖任何定时 AI 轮询：
 *   1) auto-evolve 任务成功合并后，自动续派下一单（自检优先闸门、额度耗尽、当天条件都在代码层判断）
 *   2) 子代理额度耗尽（quota_exhausted）→ 当天 auto-evolve 自动停止并写状态
 *   3) 任意任务进入非成功终态 → 唤醒 Polaris 的内部回合去按看门狗流程处理（同一 taskId+终态只唤醒一次）
 *
 * 数据侧状态文件均在用户工作区 workspace/ 下：
 *   auto-evolve-state.json          （auto-evolve 轮次状态：date / taskId / quotaExhausted …）
 *   subagent-autopilot-state.json   （已唤醒记录，避免同一终态重复唤醒）
 */
import fs from 'node:fs'
import path from 'node:path'
import { userDir } from './paths.mjs'
import { readJson, writeJson } from './json-store.mjs'
import { zonedParts, zonedToInstant } from './tz.mjs'
import { readAutoEvolveToggle } from './auto-evolve-toggle.mjs'

const AUTO_EVOLVE_STATE_FILE = 'workspace/auto-evolve-state.json'
const AUTOPILOT_STATE_FILE = 'workspace/subagent-autopilot-state.json'

const AUTO_EVOLVE_GOAL = '按 docs/AUTO-EVOLUTION.md 的两条线交替规则（开发线按 ROADMAP 优先级、优化线按旧代码优化线优先级；state 里 lastSelectedTrack 记录上一条线，轮换选另一条线）选下一步，只做一步：范围小、一次提交能完成、可验证。做完同步更新 docs/ROADMAP.md 的状态与步骤勾选、lastSelectedTrack，以及相关文档（docs/IMPLEMENTATION.md、基线、设计文档）。遵守文档红线，测试全绿、不留半成品。仅当路线图没有可推进步骤时，才从 docs/IMPLEMENTATION.md 缺口里挑一项小改进。'
const AUTO_EVOLVE_ACCEPTANCE = [
  '相关测试通过（node --check + 相关 smoke）',
  'ROADMAP.md 与相关文档已同步更新',
  '只改必要文件',
  '不影响后续功能（无半成品、无阻塞）',
  '只做一步改进，commit 信息写清代码改动与文档更新两项',
  '附改动文件清单与关键 diff 摘要',
]
const AUTO_EVOLVE_CONTEXT = '今天是当前日期；设计文档 docs/AUTO-EVOLUTION.md、路线图 docs/ROADMAP.md（读它取下一步）；红线：不改 .env、polaris.config.json、/opt/polaris/core/、supervisor.mjs、polaris.mjs、package.json、config/rules.md，不读凭证，不做被否决的方向；service/core/、packages/、web/、docs/、scripts/ 是正常代码区可以改；额度不足就停。'

/** 非成功终态：需要唤醒 Polaris 处理的结果（quota 由额度停机单独处理） */
function needsWake(task) {
  const status = task?.status
  if (status === 'failed') return true
  if (status === 'cancelled') {
    const source = task?.cancellation?.source
    return source !== 'user'
  }
  if (status === 'completed') {
    const key = String(task?.outcome?.key || '')
    if (key === 'completed_merged') return false
    // 自动验收/自动合并失败、或未完成验收就结束的任务
    return true
  }
  return false
}

export class SubagentAutopilot {
  constructor({ config, dataDir, subagent, getConversation, codeBridge = null, logger = console }) {
    this.config = config
    this.dataDir = dataDir
    this.subagent = subagent
    this.getConversation = typeof getConversation === 'function' ? getConversation : () => null
    this.codeBridge = codeBridge
    this.logger = logger
    this.timers = new Map()
  }

  /** 续派间隔（分钟）：避免刚合并完立刻连轴派单把额度一口气烧光（默认 30 分钟，可配置） */
  intervalMinutes() {
    const raw = this.config?.subagent?.autopilotIntervalMinutes
    const n = Number(raw)
    return Number.isFinite(n) && n >= 0 ? n : 30
  }

  /** 每日自动更新开始小时（配置时区，默认 9 点）：防止半夜自动跑 */
  startHour() {
    const raw = this.config?.subagent?.autopilotStartHour
    const n = Number(raw)
    return Number.isInteger(n) && n >= 0 && n <= 23 ? n : 9
  }

  _tz() {
    return this.config?.scheduler?.timezone || 'Asia/Shanghai'
  }

  /** 当前是否还没到每日开始时间 */
  _beforeStartHour(now = new Date()) {
    const p = zonedParts(now, this._tz())
    return p.hour < this.startHour()
  }

  /** 距下一个开始时刻的毫秒数（今天还没到点就是今天，否则明天） */
  _msUntilStart(now = new Date()) {
    const tz = this._tz()
    const p = zonedParts(now, tz)
    let day = { year: p.year, month: p.month, day: p.day }
    let start = zonedToInstant({ ...day, hour: this.startHour(), minute: 0, second: 0 }, tz)
    if (start.getTime() <= now.getTime()) {
      const next = new Date(Date.UTC(day.year, day.month - 1, day.day + 1))
      start = zonedToInstant({ year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(), hour: this.startHour(), minute: 0, second: 0 }, tz)
    }
    return Math.max(1000, start.getTime() - now.getTime())
  }

  _users() {
    try {
      return fs.readdirSync(path.join(this.dataDir, 'users'), { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        // code 通道：只对打开 auto-evolve 开关的用户派单；旧云端子代理路径沿用“存在状态文件”的判断
        .filter((userId) => (this.codeBridge?.enabled
          ? readAutoEvolveToggle(this.dataDir, userId).enabled === true
          : fs.existsSync(this._stateFile(userId, AUTO_EVOLVE_STATE_FILE))))
    } catch {
      return []
    }
  }

  /** 启动每日定时：每天到开始时刻（默认 09:00）代码层触发一次 auto-evolve 首单（不叫醒 AI） */
  start() {
    if (this.dailyTimer) return
    const arm = () => {
      const delay = this._msUntilStart(new Date())
      this.dailyTimer = setTimeout(async () => {
        this.dailyTimer = null
        for (const userId of this._users()) {
          try { await this._chainNext(userId) } catch (err) { this.logger?.error?.('[subagent-autopilot] daily kick failed', err?.message || err) }
        }
        arm()
      }, delay)
      this.dailyTimer.unref?.()
    }
    arm()
    // 启动时恢复：若服务重启丢了定时器（如刚合并完就的重启），立刻补一次续派检查；
    // 各项闸门（开始时间、冷却、自检、额度）照常生效，不会乱派。
    for (const userId of this._users()) {
      try { Promise.resolve(this._chainNext(userId)).catch((err) => this.logger?.error?.('[subagent-autopilot] boot resume failed', err?.message || err)) } catch (err) { this.logger?.error?.('[subagent-autopilot] boot resume error', err?.message || err) }
    }
  }

  stop() {
    if (this.dailyTimer) clearTimeout(this.dailyTimer)
    this.dailyTimer = null
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  _scheduleChain(userId, delayMs) {
    if (this.timers.has(userId)) return
    const timer = setTimeout(() => {
      this.timers.delete(userId)
      this._chainNext(userId).catch((err) => this.logger?.error?.('[subagent-autopilot] scheduled chain failed', err?.message || err))
    }, Math.max(1000, delayMs))
    timer.unref?.()
    this.timers.set(userId, timer)
  }

  _today() {
    const timeZone = this.config?.scheduler?.timezone || 'Asia/Shanghai'
    try {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())
      const get = (t) => parts.find((p) => p.type === t)?.value || ''
      return `${get('year')}-${get('month')}-${get('day')}`
    } catch {
      return new Date().toISOString().slice(0, 10)
    }
  }

  _stateFile(userId, rel) {
    return path.join(userDir(this.dataDir, userId), rel)
  }

  readAutoEvolveState(userId) {
    return readJson(this._stateFile(userId, AUTO_EVOLVE_STATE_FILE), {}) || {}
  }

  writeAutoEvolveState(userId, patch) {
    const next = { ...this.readAutoEvolveState(userId), ...patch, updatedAt: new Date().toISOString() }
    writeJson(this._stateFile(userId, AUTO_EVOLVE_STATE_FILE), next)
    return next
  }

  _readAutopilotState(userId) {
    const state = readJson(this._stateFile(userId, AUTOPILOT_STATE_FILE), null)
    return state && typeof state === 'object' ? { woken: {}, ...state } : { woken: {} }
  }

  _markWoken(userId, key) {
    const state = this._readAutopilotState(userId)
    state.woken[key] = new Date().toISOString()
    writeJson(this._stateFile(userId, AUTOPILOT_STATE_FILE), state)
  }

  isAutoEvolveTask(task) {
    return task?.origin === 'auto-evolve' || task?.profile === 'auto-evolve'
  }

  /**
   * 是否属于「主人的需求」（手动/用户派单）：
   * 自动迭代（auto-evolve）和夜间自检（selfcheck）这类系统任务额度不足时可以直接停；
   * 其余（默认 manual）都是主人的需求，子代理干不了必须由 Polaris 自己接管完成。
   */
  isUserTask(task) {
    const origin = String(task?.origin || (task?.profile ? '' : 'manual'))
    if (origin === 'auto-evolve' || origin === 'selfcheck') return false
    if (!origin && (task?.profile === 'auto-evolve' || task?.profile === 'selfcheck')) return false
    return true
  }

  /** 入口：子代理任务到达终态后由 SubagentService._notify 调用 */
  async onTerminal(userId, task) {
    if (!userId || !task?.taskId) return { skipped: true }
    try {
      if (task.status === 'quota_exhausted') {
        this._markQuotaExhausted(userId, task)
        // 代码层保证：主人的需求不因子代理没额度而搁置 → 自动唤醒 Polaris 亲自接管完成；
        // 自动迭代/自检等系统任务则直接停止（等额度恢复或次日再续）。
        if (this.isUserTask(task)) {
          const wake = await this._wakeQuotaTakeover(userId, task)
          return { action: 'quota-takeover', wake }
        }
        return { action: 'quota-stop' }
      }
      const auto = this.isAutoEvolveTask(task)
      const ok = task.status === 'completed' && task.outcome?.key === 'completed_merged'
      if (auto && ok) {
        const next = await this._chainNext(userId)
        return next
      }
      if (needsWake(task)) {
        await this._wakeOwner(userId, task)
        return { action: 'wake' }
      }
      return { skipped: true }
    } catch (err) {
      this.logger?.error?.('[subagent-autopilot] onTerminal failed', err?.message || err)
      return { error: String(err?.message || err) }
    }
  }

  _markQuotaExhausted(userId, task) {
    const today = this._today()
    this.writeAutoEvolveState(userId, {
      date: today,
      quotaExhausted: true,
      quotaNote: `子代理额度耗尽（task ${task.taskId}）`,
    })
  }

  /**
   * auto-evolve 成功后自动续派下一单（代码层）。
   * 条件：当天状态未标额度耗尽；自检阶段已结束（复用 dispatch 的阶段闸门）；没有在跑/排队的 auto-evolve。
   */
  async _chainNext(userId) {
    if (this.codeBridge?.enabled && !readAutoEvolveToggle(this.dataDir, userId).enabled) return { action: 'disabled' }
    const today = this._today()
    let state = this.readAutoEvolveState(userId)
    if (state.date !== today) {
      // 跨天：额度标记按天重置
      state = { ...state, date: today, quotaExhausted: false }
      this.writeAutoEvolveState(userId, { date: today, quotaExhausted: false })
    }
    if (state.quotaExhausted === true) return { action: 'stop-quota' }

    // 每日开始时间（默认 09:00）：没到点就顺延到点再触发，避免半夜自动跑
    if (this._beforeStartHour(new Date())) {
      const waitMs = this._msUntilStart(new Date())
      this._scheduleChain(userId, waitMs)
      return { action: 'wait-start', waitMs }
    }

    // 续派冷却：不让刚合并完就立刻连轴派下一单（默认 30 分钟）
    const intervalMin = this.intervalMinutes()
    const nextAt = Date.parse(state.nextEvolveAt || '') || 0
    const now = Date.now()
    if (intervalMin > 0 && nextAt > now) {
      this._scheduleChain(userId, nextAt - now)
      return { action: 'wait', waitMs: nextAt - now }
    }

    const gate = this.subagent._dispatchGate(userId, 'auto-evolve', 'auto-evolve', false)
    if (gate) {
      // 闸门未过（如自检还没跑完）→ 30 分钟后代码层再试一次，不叫醒 AI
      this._scheduleChain(userId, 30 * 60000)
      return { action: 'deferred', reason: gate.reason }
    }

    let res = null
    if (this.codeBridge?.enabled) {
      // code 通道：已有未结束（排队/运行/待指令）的 auto-evolve 任务就等它，不叠加派单
      const st = this.codeBridge.status(userId)
      if ((st.activeTasks || []).some((t) => t.source === 'auto-evolve')) return { action: 'busy' }
      if (!this.codeBridge.online(userId)) return { action: 'offline' }
      const r = this.codeBridge.requestTask(userId, {
        kind: 'change',
        requirement: AUTO_EVOLVE_GOAL,
        context: AUTO_EVOLVE_CONTEXT + '\n验收标准：' + AUTO_EVOLVE_ACCEPTANCE.join('；'),
        source: 'auto-evolve',
      })
      res = r.taskId ? { taskId: r.taskId, status: 'queued' } : null
    } else {
      // 避免重复派单：已有排队/运行中的 auto-evolve 任务就等它
      const list = this.subagent.list(userId, { limit: 20 }) || []
      if (list.some((t) => this.isAutoEvolveTask(t) && ['queued', 'running'].includes(t.status))) {
        return { action: 'busy' }
      }

      res = await this.subagent.dispatch(userId, {
        goal: AUTO_EVOLVE_GOAL,
        workdir: '/opt/polaris/src',
        acceptance: AUTO_EVOLVE_ACCEPTANCE,
        context: AUTO_EVOLVE_CONTEXT,
        profile: 'auto-evolve',
        origin: 'auto-evolve',
        waitSeconds: 0,
      })
    }
    if (!res) return { action: 'skipped' }
    if (res.quotaExhausted) {
      this._markQuotaExhausted(userId, { taskId: res.taskId || 'unknown' })
      return { action: 'quota-exhausted' }
    }
    if (res.deferred) return { action: 'deferred', reason: res.reason }
    if (res.taskId) {
      const nowIso = new Date().toISOString()
      this.writeAutoEvolveState(userId, {
        date: today,
        taskId: res.taskId,
        profile: 'auto-evolve',
        status: 'dispatched',
        startedAt: nowIso,
        nextEvolveAt: intervalMin > 0 ? new Date(now + intervalMin * 60000).toISOString() : null,
        note: '由 subagent-autopilot 自动续派',
      })
    }
    return { action: 'dispatched', taskId: res.taskId }
  }

  /**
   * 子代理因额度耗尽没法执行「主人的需求」→ 代码层强制唤醒 Polaris 亲自接管（同一任务只唤醒一次）。
   * 不依赖提示词自觉：哪怕当前回合漏了接管，下一回合也会被拉起来补做，直到需求真正实现。
   */
  async _wakeQuotaTakeover(userId, task) {
    const key = `${task.taskId}:quota_takeover`
    const state = this._readAutopilotState(userId)
    if (state.woken[key]) return { action: 'already-woken' }
    const conversation = this.getConversation()
    if (!conversation?.runTurn) return { action: 'no-conversation' }
    this._markWoken(userId, key)
    const goal = String(task.brief?.goal || task.goal || '').trim()
    const acceptance = Array.isArray(task.brief?.acceptance) ? task.brief.acceptance : (Array.isArray(task.acceptance) ? task.acceptance : [])
    const context = String(task.brief?.context || task.context || '').trim()
    const prompt = [
      '【子代理额度耗尽｜主人需求由你亲自接管】代码层检测到子代理因额度/鉴权不可用没法执行，这是主人的需求，必须实现，不能停在这里等主人再催。',
      `任务：${task.taskId}（档位 ${task.profile || 'default'}）`,
      goal ? `目标：${goal}` : '',
      acceptance.length ? `验收标准：${acceptance.map((a) => String(a)).join('；')}` : '',
      context ? `补充上下文：${context.slice(0, 800)}` : '',
      '先确认这个需求是否已经在当前会话里由你自己做完（最近几条回复/提交里已实现则跳过）；没做完就现在直接动手自己完成：读代码→修改→自测→按流程提交/合并（需要部署就部署）。',
      '不要问主人「要不要我自己来」，不要只发通知就结束；只有确实遇到必须主人决定的问题才发一条简短消息说明。完成或卡住时按常规汇报。',
    ].filter(Boolean).join('\n')
    try {
      conversation.runTurn({
        userId,
        sessionId: 'default',
        text: prompt,
        messageId: null,
        sourceDevice: null,
        channel: 'scheduler',
      }).catch((err) => this.logger?.error?.('[subagent-autopilot] quota takeover turn failed', err?.message || err))
      return { action: 'wake' }
    } catch (err) {
      this.logger?.error?.('[subagent-autopilot] quota takeover wake error', err?.message || err)
      return { action: 'wake-error' }
    }
  }

  /** 非成功终态 → 唤醒 Polaris 内部回合（每个 taskId+outcome 只唤醒一次） */
  async _wakeOwner(userId, task) {
    const key = `${task.taskId}:${task.outcome?.key || task.status}`
    const state = this._readAutopilotState(userId)
    if (state.woken[key]) return { action: 'already-woken' }
    const conversation = this.getConversation()
    if (!conversation?.runTurn) return { action: 'no-conversation' }
    this._markWoken(userId, key)
    const isUser = this.isUserTask(task)
    const prompt = [
      '【子代理出错｜事件触发】子代理任务进入非成功终态，需要你按看门狗规则处理（不用等主人提醒）：',
      `任务：${task.taskId}（档位 ${task.profile || 'default'}，状态 ${task.status}，结果 ${task.outcome?.key || '-'}）`,
      `原因：${String(task.outcome?.detail || task.error?.message || task.merge?.error || '').slice(0, 300)}`,
      isUser
        ? '流程：先看它的分支/worktree 还在不在；在就自己复核 diff 并跑 node --check + 相关 smoke，通过就合并 main 并 push（有冲突就手动合并）；过不了或没产出就重派一次（带上失败原因和反馈）；如果重派不了或子代理仍不可用，这是主人的需求，就由你自己动手做完整（读代码→修改→自测→按流程提交/合并），做完再汇报，不能搁置。'
        : '流程：先看它的分支/worktree 还在不在；在就自己复核 diff 并跑 node --check + 相关 smoke，通过就合并 main 并 push（有冲突就手动合并）；过不了或没产出就重派一次（带上失败原因和反馈）；都处理不了就主动发一条消息通知主人（1-3 句，说清哪单、卡在哪、你做了什么、要主人决定什么）。',
      '处理完把结果记进 workspace/subagent-watchdog-state.json 的 handled；全部处理好就只输出 [SILENT]。',
    ].join('\n')
    try {
      // 不等待整个回合结束，避免阻塞子代理收尾流水线
      const isAuto = this.isAutoEvolveTask(task)
      conversation.runTurn({
        userId,
        sessionId: 'default',
        text: prompt,
        messageId: null,
        sourceDevice: null,
        channel: 'scheduler',
      }).then(() => {
        // auto-evolve 的失败单被处理完（合并或重派）后，把自动续派链接回去：
        // _chainNext 会照常检查冷却、开始时间、自检闸门、额度，以及是否已有在跑任务（重派了就不会重复派）。
        if (isAuto) {
          Promise.resolve(this._chainNext(userId)).catch((err) => this.logger?.error?.('[subagent-autopilot] resume chain failed', err?.message || err))
        }
      }).catch((err) => this.logger?.error?.('[subagent-autopilot] wake turn failed', err?.message || err))
      return { action: 'wake' }
    } catch (err) {
      this.logger?.error?.('[subagent-autopilot] wake error', err?.message || err)
      return { action: 'wake-error' }
    }
  }

  /** PC 代码代理任务结果回调（code 通道的 auto-evolve 续派/停机） */
  async onCodeTaskResult(userId, task, card = {}) {
    if (!this.codeBridge?.enabled) return { action: 'disabled' }
    const isAuto = task?.source === 'auto-evolve' || task?.origin === 'auto-evolve'
    if (!isAuto) return { action: 'ignored' }
    const errText = [card?.error, card?.summary, task?.error?.message, task?.error].filter(Boolean).join(' ')
    if (card?.errorKind === 'quota' || /quota_exhausted|额度耗尽|预扣费额度失败|\b403\b/i.test(errText)) {
      this._markQuotaExhausted(userId, { taskId: task.taskId })
      return { action: 'quota-exhausted' }
    }
    const today = this._today()
    const intervalMin = this.intervalMinutes()
    const status = String(card?.status || task?.status || '')
    const ok = ['ready', 'done', 'merged', 'pushed', 'deployed', 'answered'].includes(status)
    this.writeAutoEvolveState(userId, {
      date: today,
      status: ok ? 'ready' : 'failed',
      lastTaskId: task.taskId,
      nextEvolveAt: intervalMin > 0 ? new Date(Date.now() + intervalMin * 60000).toISOString() : null,
      note: ok ? 'auto-evolve 任务已就绪/完成，等主人指令合并' : 'auto-evolve 任务未成功，按规定继续',
    })
    this._scheduleChain(userId, Math.max(1000, intervalMin * 60000))
    return { action: ok ? 'scheduled' : 'failed-scheduled' }
  }

  /** 开关打开时立即检查是否该派单（owner 工具调用） */
  kick(userId) {
    return this._chainNext(userId)
  }

  /** 开关切换：关闭时清掉该用户待触发的续派定时器 */
  onToggle(userId, enabled) {
    if (!enabled) {
      const timer = this.timers.get(userId)
      if (timer) clearTimeout(timer)
      this.timers.delete(userId)
      return { action: 'disabled' }
    }
    return this.kick(userId)
  }
}

export const AUTOPILOT_CONSTANTS = { AUTO_EVOLVE_STATE_FILE, AUTOPILOT_STATE_FILE, AUTO_EVOLVE_GOAL }

/**
 * 子代理自动驾驶员冒烟（不启动服务）：
 *   1) Codex --json 错误事件里的额度失败 → 识别成 quota_exhausted（不再漏成 SUBAGENT_CODEX_FAILED）
 *   2) 额度耗尽 → 代码层写 auto-evolve 状态 quotaExhausted=true，并在 dispatch 阶段闸门拦下 auto-evolve
 *   3) auto-evolve 任务合并成功 → 自动续派下一单（代码层，不靠 AI 轮询）
 *   4) 失败终态 → 只唤醒一次（同一个 taskId+终态去重）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { SubagentService } from '../service/core/subagent.mjs'
import { SubagentAutopilot } from '../service/core/subagent-autopilot.mjs'
import { zonedParts } from '../service/core/tz.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-autopilot-'))
const dataDir = path.join(tmp, 'data')
const repo = path.join(tmp, 'repo')
fs.mkdirSync(repo, { recursive: true })
fs.writeFileSync(path.join(repo, 'README.md'), '# Demo\n')
execFileSync('git', ['-C', repo, 'init', '-q'])
execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@local', 'add', '-A'])
execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', 'init'])

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

const userId = 'u1'
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
const userRoot = path.join(dataDir, 'users', userId)
fs.mkdirSync(path.join(userRoot, 'workspace'), { recursive: true })

// ── 1. Codex --json 错误事件额度失败识别 ─────────────────────────────────────
const fakeCodex = path.join(tmp, 'fake-codex.cjs')
fs.writeFileSync(fakeCodex, `#!/usr/bin/env node
const fs = require('node:fs')
process.stdin.on('data', () => {})
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 't-1' }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5 (unexpected status 403 Forbidden: 预扣费额度失败, 当前可支配额度: $0.002378)' }) + '\\n')
  process.exit(1)
})
`)
fs.chmodSync(fakeCodex, 0o755)
const quotaService = new SubagentService({
  config: { subagent: { executor: 'codex', codexBin: fakeCodex, timeoutMs: 20000, autoReview: false, autoMerge: false, notify: false, profiles: { 'auto-evolve': {} } } },
  dataDir,
  env: {},
  logger: { error() {} },
})
const quotaTask = await quotaService.dispatch(userId, { goal: 'quota test', workdir: repo, waitSeconds: 10 })
check('--json 额度错误识别为 quota_exhausted', quotaTask.status === 'quota_exhausted' && quotaTask.error?.code === 'SUBAGENT_QUOTA', JSON.stringify({ status: quotaTask.status, error: quotaTask.error }))

// ── 2. autopilot：额度耗尽写状态 + dispatch 阶段闸门拦截 ─────────────────────
const makes = []
const fakeSubagent = {
  _dispatchGate: () => null,
  list: () => [],
  dispatch: async (uid, args) => { makes.push(args); return { taskId: 'sub_next', status: 'queued' } },
}
const wakeCalls = []
const fakeConversation = { runTurn: (input) => { wakeCalls.push(input); return Promise.resolve({ ok: true }) } }
const autopilotConfig = { scheduler: { timezone: 'Asia/Shanghai' }, subagent: { autopilotIntervalMinutes: 0, autopilotStartHour: 0 } }
const autopilot = new SubagentAutopilot({ config: autopilotConfig, dataDir, subagent: fakeSubagent, getConversation: () => fakeConversation, logger: { error() {} } })

await autopilot.onTerminal(userId, { taskId: 't_quota', status: 'quota_exhausted', profile: 'auto-evolve', origin: 'auto-evolve' })
const state1 = JSON.parse(fs.readFileSync(path.join(userRoot, 'workspace', 'auto-evolve-state.json'), 'utf8'))
check('额度耗尽写入 auto-evolve 状态', state1.date === today && state1.quotaExhausted === true, JSON.stringify(state1))

fs.writeFileSync(path.join(userRoot, 'workspace', 'selfcheck-state.json'), JSON.stringify({ date: today, status: 'done', taskIds: [] }))
const blocked = await quotaService.dispatch(userId, { goal: 'g', workdir: repo, profile: 'auto-evolve', origin: 'auto-evolve', waitSeconds: 0 })
check('额度耗尽后 auto-evolve 派单被代码层拦下', blocked?.deferred === true && blocked?.quotaExhausted === true, JSON.stringify(blocked))
const manualOk = await quotaService.dispatch(userId, { goal: 'g2', workdir: repo, waitSeconds: 0 })
check('手动派单不受额度停机闸门影响', !!manualOk?.taskId && manualOk.deferred !== true, JSON.stringify(manualOk))

// ── 3. auto-evolve 成功后自动续派（代码层） ─────────────────────────────────
const stateFile = path.join(userRoot, 'workspace', 'auto-evolve-state.json')
fs.writeFileSync(stateFile, JSON.stringify({ date: today, quotaExhausted: false, taskId: 'sub_prev' }))
const res = await autopilot.onTerminal(userId, { taskId: 'sub_prev', status: 'completed', profile: 'auto-evolve', origin: 'auto-evolve', outcome: { key: 'completed_merged' } })
check('auto-evolve 合并成功后自动续派下一单', res?.action === 'dispatched' && makes.length === 1 && makes[0].profile === 'auto-evolve' && makes[0].origin === 'auto-evolve', JSON.stringify({ res, makes }))
const state2 = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
check('续派后状态写入新 taskId', state2.taskId === 'sub_next' && state2.status === 'dispatched', JSON.stringify(state2))

// 冷却：默认 30 分钟内不再续派（等 nextEvolveAt 到点再派）
const coolConfig = { scheduler: { timezone: 'Asia/Shanghai' }, subagent: { autopilotIntervalMinutes: 30, autopilotStartHour: 0 } }
const coolAutopilot = new SubagentAutopilot({ config: coolConfig, dataDir, subagent: fakeSubagent, getConversation: () => fakeConversation, logger: { error() {} } })
coolAutopilot.writeAutoEvolveState(userId, { nextEvolveAt: new Date(Date.now() + 10 * 60000).toISOString() })
const beforeCool = makes.length
const coolRes = await coolAutopilot.onTerminal(userId, { taskId: 'sub_prev_cool', status: 'completed', profile: 'auto-evolve', origin: 'auto-evolve', outcome: { key: 'completed_merged' } })
check('冷却期内不立即续派（安排到点再试）', coolRes?.action === 'wait' && makes.length === beforeCool && coolAutopilot.timers.has(userId), JSON.stringify(coolRes))
if (coolAutopilot.timers.has(userId)) clearTimeout(coolAutopilot.timers.get(userId))

// 闸门被拦（自检未完成）时不续派
const gatedSub = { ...fakeSubagent, _dispatchGate: () => ({ deferred: true, reason: 'selfcheck 阶段今天尚未完成' }) }
const gatedAutopilot = new SubagentAutopilot({ config: autopilotConfig, dataDir, subagent: gatedSub, getConversation: () => fakeConversation, logger: { error() {} } })
const before = makes.length
const res2 = await gatedAutopilot.onTerminal(userId, { taskId: 'sub_prev2', status: 'completed', profile: 'auto-evolve', origin: 'auto-evolve', outcome: { key: 'completed_merged' } })
check('自检闸门未过时不续派', res2?.action === 'deferred' && makes.length === before, JSON.stringify(res2))

// ── 3.5 主人需求遇到子代理额度耗尽 → 代码层唤醒 Polaris 亲自接管（不靠提示词） ──
check('auto-evolve 额度耗尽不唤醒接管（直接停）', wakeCalls.length === 0, JSON.stringify(wakeCalls.map((c) => c.text?.slice(0, 40))))
const userQuotaTask = { taskId: 'sub_user_quota', status: 'quota_exhausted', profile: 'default', origin: 'manual', brief: { goal: '修复 App 刷新问题', acceptance: ['页面不再刷新'], context: '来自主人反馈' } }
const takeover = await autopilot.onTerminal(userId, userQuotaTask)
await autopilot.onTerminal(userId, userQuotaTask)
check('主人需求子代理额度耗尽 → 代码层自动唤醒亲自接管（去重）', takeover?.action === 'quota-takeover' && takeover?.wake?.action === 'wake' && wakeCalls.length === 1 && /亲自接管/.test(wakeCalls[0].text) && /修复 App 刷新问题/.test(wakeCalls[0].text), JSON.stringify({ takeover, wakes: wakeCalls.length }))
// 额度耗尽会停掉当天 auto-evolve 状态，后续用例重置回可用状态继续测
fs.writeFileSync(stateFile, JSON.stringify({ date: today, quotaExhausted: false, taskId: 'sub_prev' }))

// ── 4. 失败终态唤醒（去重） ─────────────────────────────────────────────────
const beforeFailWake = wakeCalls.length
const failTask = { taskId: 'sub_fail', status: 'failed', profile: 'default', error: { code: 'X', message: 'boom' }, outcome: { key: 'failed', detail: 'boom' } }
await autopilot.onTerminal(userId, failTask)
await autopilot.onTerminal(userId, failTask)
check('失败终态唤醒 Polaris 且同一终态只唤醒一次', wakeCalls.length === beforeFailWake + 1 && wakeCalls[beforeFailWake].channel === 'scheduler' && /sub_fail/.test(wakeCalls[beforeFailWake].text), JSON.stringify(wakeCalls.map((c) => c.text?.slice(0, 60))))
const mergedWake = wakeCalls.length
await autopilot.onTerminal(userId, { taskId: 'sub_ok', status: 'completed', profile: 'default', outcome: { key: 'completed_merged' } })
check('成功终态不唤醒', wakeCalls.length === mergedWake)

// auto-evolve 失败单被处理后，自动续派链接回去
const beforeResume = makes.length
await autopilot.onTerminal(userId, { taskId: 'sub_auto_fail', status: 'failed', profile: 'auto-evolve', origin: 'auto-evolve', error: { code: 'X', message: 'x' }, outcome: { key: 'failed', detail: 'x' } })
await new Promise((r) => setTimeout(r, 30))
check('auto-evolve 失败单唤醒处理完后恢复自动续派', wakeCalls.length === mergedWake + 1 && makes.length === beforeResume + 1, JSON.stringify({ wakes: wakeCalls.length, makes: makes.length }))

// 5. 每日开始时间（默认 09:00）：未到点不派单，安排到点再试
{
  const h = zonedParts(new Date(), 'Asia/Shanghai').hour
  const startCfg = { scheduler: { timezone: 'Asia/Shanghai' }, subagent: { autopilotIntervalMinutes: 0, autopilotStartHour: h < 23 ? h + 1 : 0 } }
  const startAutopilot = new SubagentAutopilot({ config: startCfg, dataDir, subagent: fakeSubagent, getConversation: () => fakeConversation, logger: { error() {} } })
  const before = makes.length
  const startRes = await startAutopilot.onTerminal(userId, { taskId: 'sub_prev_start', status: 'completed', profile: 'auto-evolve', origin: 'auto-evolve', outcome: { key: 'completed_merged' } })
  const expectWait = h < 23
  check('未到每日开始时间不续派（等到点再试）', (expectWait ? startRes?.action === 'wait-start' && makes.length === before : !!startRes?.action) && startAutopilot._msUntilStart(new Date()) > 0, JSON.stringify({ h, startRes }))
  startAutopilot.stop()
}

console.log(`\n✅ 子代理自动驾驶员冒烟：${passed} 通过，${failed} 失败`)
if (failed) process.exit(1)

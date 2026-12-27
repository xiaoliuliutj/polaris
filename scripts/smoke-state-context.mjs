/**
 * 批次 1 冒烟（秒级，不启动服务）：心情状态机 / 主人状态 / 日程增强 / 日程归档 / 定时任务历史留档
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyMoodDelta, prepareState, stateEvent, stateSet, stateStatus, readState, evaluateState, reloadStateDefinition } from '../service/core/state.mjs'
import { judgeMoodDelta } from '../service/core/mood-judge.mjs'
import { updateUserContext, formatUserContextLine, readUserContext, deriveUserContext } from '../service/core/user-context.mjs'
import {
  ScheduleStore,
  computeFirstConfirmAtMs,
  computeNextConfirmAtMs,
  MAX_CONFIRM_ASKS,
} from '../service/core/schedule-store.mjs'
import { MemoryStore } from '../service/core/memory-store.mjs'
import { syncScheduleArchive, appendScheduleHistory } from '../service/core/schedule-archive.mjs'
import { appendCronRun, readCronArchive } from '../service/core/cron-history.mjs'
import { CronStore } from '../service/core/cron-store.mjs'
import { DeliveryStore } from '../service/core/delivery-store.mjs'
import { Scheduler } from '../service/core/scheduler.mjs'
import { ToolRegistry } from '../service/core/tools.mjs'
import { buildSystemPrompt, buildTurnContext } from '../service/core/prompt.mjs'
import { cronHistoryFile, cronArchiveFile, scheduleHistoryFile } from '../service/core/paths.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-state-'))
const dataDir = path.join(tmp, 'data')

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

try {
  // ---- 心情状态机 ----
  const fixedNow = new Date('2026-12-26T22:30:00+08:00')
  const prep = prepareState(dataDir, 'u1', { isChat: true, now: fixedNow, recentAssistant: ['（喵）'] })
  check('prepareState 生成内部状态卡', /【内部状态/.test(prep.line) && /心情：/.test(prep.line) && /精力/.test(prep.line) && /亲密度/.test(prep.line), prep.line)
  check('内部状态卡含最近事件/表达提示/避免重复', /最近事件/.test(prep.line) && /表达提示/.test(prep.line) && /避免重复/.test(prep.line), prep.line)

  stateSet(dataDir, 'u1', 'mood', 0, { now: fixedNow })
  const praised = stateEvent(dataDir, 'u1', 'praise', { note: '测试夸夸', now: fixedNow })
  check('stateEvent praise 提升 mood/excitement 并记事件', praised.state.mood > 0.5 && praised.state.affection >= 52 && /已触发事件 praise/.test(praised.text), praised.text)
  const s0 = readState(dataDir, 'u1')
  check('stateEvent 落盘可读回', s0.mood === Number(s0.mood.toFixed(2)) && s0.events.some((e) => e.name === 'praise'))
  const setEnergy = stateSet(dataDir, 'u1', 'energy', 42, { reason: '测试', now: fixedNow })
  check('stateSet 直接设置属性', readState(dataDir, 'u1').energy === 42 && /energy=42/.test(setEnergy.text), setEnergy.text)
  let unknownErr = ''
  try { stateEvent(dataDir, 'u1', 'no_such_event', { now: fixedNow }) } catch (err) { unknownErr = err.message }
  check('stateEvent 未知事件报错', /未知事件/.test(unknownErr), unknownErr)
  const status = stateStatus(dataDir, 'u1', { now: fixedNow })
  check('stateStatus 返回状态卡', /【内部状态/.test(status.text) && typeof status.view.moodState?.label === 'string')
  check('reloadStateDefinition 可重新加载定义', reloadStateDefinition().ok === true)
  const evalView = evaluateState(readState(dataDir, 'u1'), fixedNow)
  check('evaluateState 派生心情档位/亲密度档位', !!evalView.moodState?.label && !!evalView.affectionLevel?.label)

  // 新用户首次结算会随机触发起床结算（可能为负），先固定心情为 0 再测判定增量
  stateSet(dataDir, 'mood-judge', 'mood', 0, { now: fixedNow })
  const judged = applyMoodDelta(dataDir, 'mood-judge', 0.6, '主人暖心感谢', { now: fixedNow })
  check('applyMoodDelta 修改 mood 并写入 lastJudge', judged.state.mood > 0 && judged.state.lastJudge?.delta === 0.6 && judged.state.lastJudge.reason === '主人暖心感谢' && judged.state.lastJudge.at === fixedNow.toISOString())
  stateSet(dataDir, 'mood-judge', 'mood', 1.9, { now: fixedNow })
  const clampedMood = applyMoodDelta(dataDir, 'mood-judge', 1.2, '测试夹紧', { now: fixedNow })
  check('applyMoodDelta 将 mood 夹紧到上限 +2', clampedMood.state.mood === 2 && clampedMood.state.events.length === 0)
  const judgedCard = stateStatus(dataDir, 'mood-judge', { now: fixedNow }).text
  check('状态卡展示最近判定', /最近判定：22:30 互动（mood \+1\.2）：测试夹紧/.test(judgedCard), judgedCard)
  stateSet(dataDir, 'mood-judge', 'mood', -1.9, { now: fixedNow })
  const lowerClampedMood = applyMoodDelta(dataDir, 'mood-judge', -1.2, '负向夹紧', { now: fixedNow })
  check('applyMoodDelta 将 mood 夹紧到下限 -2', lowerClampedMood.state.mood === -2)

  const mockJudge = async (text) => judgeMoodDelta({
    client: { complete: async () => ({ text }) },
    userText: '谢谢你', assistantText: '不客气', currentMood: 0.2,
  })
  const normalJudge = await mockJudge('{"delta":0.8,"reason":"收到感谢"}')
  check('judgeMoodDelta 解析 JSON', normalJudge?.delta === 0.8 && normalJudge.reason === '收到感谢', JSON.stringify(normalJudge))
  const boundedJudge = await mockJudge('{"delta":8,"reason":"原因"}')
  check('judgeMoodDelta 将 delta 夹紧到 +1.2', boundedJudge?.delta === 1.2, JSON.stringify(boundedJudge))
  const invalidJudge = await mockJudge('这不是 JSON')
  check('judgeMoodDelta 非 JSON 返回 null', invalidJudge === null, JSON.stringify(invalidJudge))
  const failedJudge = await judgeMoodDelta({ client: { complete: async () => { throw new Error('mock failure') } }, userText: 'a', assistantText: 'b', currentMood: 0 })
  check('judgeMoodDelta 模型异常返回 null', failedJudge === null, JSON.stringify(failedJudge))

  // ---- 主人状态 ----
  updateUserContext(dataDir, 'u1', {
    activity: { key: 'working', text: '写代码', source: 'user' },
    location: { city: '北京市', district: '昌平区', source: 'user' },
    note: '测试备注',
  }, { now: fixedNow })
  const ctx = readUserContext(dataDir, 'u1')
  check('user-context 更新落盘', ctx.activity?.text === '写代码' && ctx.location?.city === '北京市' && ctx.note === '测试备注', JSON.stringify(ctx))
  const schedsForCtx = [{ id: 's-ctx', title: '午饭', startAt: fixedNow.toISOString(), estimatedMinutes: 30, status: 'pending' }]
  const derived = deriveUserContext(dataDir, 'u1', { now: fixedNow, schedules: schedsForCtx })
  check('deriveUserContext 用新鲜活动与当前日程', derived.activity.text === '写代码' && derived.currentSchedule?.title === '午饭', JSON.stringify(derived))
  stateEvent(dataDir, 'u1', 'scold', { now: fixedNow }) // 不影响 user context
  const ctxLine = formatUserContextLine(dataDir, 'u1', { now: fixedNow, schedules: schedsForCtx })
  check('formatUserContextLine 一行可读', /^【主人状态】位置 北京市·昌平区|^【主人状态】位置 未知/.test(ctxLine) && /活动 写代码（主人说的）/.test(ctxLine) && /可打扰 忙/.test(ctxLine) && /当前日程「午饭」/.test(ctxLine), ctxLine)
  updateUserContext(dataDir, 'u1', { routine: { mode: 'free' } }, { now: fixedNow })
  check('routine mode=free 可更新', readUserContext(dataDir, 'u1').routine.mode === 'free')

  // ---- 状态 / 主人状态 / 日程 工具 ----
  const scheduleStore = new ScheduleStore(dataDir, { timezone: 'Asia/Shanghai' })
  const registry = new ToolRegistry({
    devices: { list: () => [], call: async () => ({}) },
    memory: {},
    files: null,
    config: {},
    dataDir,
    scheduleStore,
  })
  const names = registry.schemas().map((t) => t.name)
  check('工具表含 state / user_context / schedule.*', ['state', 'user_context', 'schedule.add', 'schedule.list', 'schedule.update', 'schedule.delete'].every((n) => names.includes(n)), names.join(','))
  const stateTool = await registry.execute('state', { action: 'get' }, { userId: 'u1', role: 'owner' })
  check('state 工具 get', typeof stateTool.data === 'string' && /【内部状态/.test(stateTool.data), JSON.stringify(stateTool.data))
  const stateSetTool = await registry.execute('state', { action: 'set', attr: 'energy', value: 33 }, { userId: 'u1', role: 'owner' })
  check('state 工具 set', /energy=33/.test(stateSetTool.data), stateSetTool.data)
  const ucTool = await registry.execute('user_context', { action: 'get' }, { userId: 'u1', role: 'owner' })
  check('user_context 工具 get', /【主人状态】/.test(ucTool.data), ucTool.data)
  const ucUpdate = await registry.execute('user_context', { action: 'update', activityKey: 'leisure', activityText: '放松', city: '北京市', district: '海淀区' }, { userId: 'u1', role: 'owner' })
  check('user_context 工具 update', /已更新主人状态/.test(ucUpdate.data) && /活动 放松/.test(ucUpdate.data) && /北京市·海淀区/.test(ucUpdate.data), ucUpdate.data)

  // ---- 日程增强 ----
  const futureStart = new Date(Date.now() + 24 * 3600_000)
  futureStart.setMinutes(0, 0, 0)
  const startIso = futureStart.toISOString()
  const addTool = await registry.execute('schedule.add', {
    title: '工具日程', startAt: startIso, estimatedMinutes: 45, remindBeforeMinutes: 10,
  }, { userId: 'u1', role: 'owner' })
  check('schedule.add 按 estimatedMinutes 生成 expectedDoneAt', /已添加日程/.test(addTool.data) && /预计耗时 45 分钟/.test(addTool.data), addTool.data)
  const listTool = await registry.execute('schedule.list', {}, { userId: 'u1', role: 'owner' })
  check('schedule.list 列出日程', /工具日程/.test(listTool.data) && /id: sch_/.test(listTool.data), listTool.data)
  const scheduleId = /id: (sch_[a-z0-9]+)/.exec(listTool.data)?.[1]
  const updTool = await registry.execute('schedule.update', { id: scheduleId, confirmReply: 'done', outcome: '做完了' }, { userId: 'u1', role: 'owner' })
  check('schedule.update confirmReply=done 标完成', /已完成/.test(updTool.data) && /结果：做完了/.test(updTool.data), updTool.data)

  const auto = scheduleStore.create('u2', {
    title: '固定时间窗', startAt: startIso, expectedDoneAt: new Date(futureStart.getTime() + 90 * 60_000).toISOString(), autoComplete: true,
  })
  check('日程默认 estimatedMinutes/expectedDoneAt 推导', auto.estimatedMinutes === 90 && auto.autoComplete === true && auto.nextConfirmAt === auto.expectedDoneAt, JSON.stringify({ est: auto.estimatedMinutes, next: auto.nextConfirmAt, expected: auto.expectedDoneAt }))
  const plain = scheduleStore.create('u2', { title: '默认耗时', startAt: startIso })
  check('未传 estimatedMinutes 兜底 60 分钟', plain.estimatedMinutes === 60 && Date.parse(plain.expectedDoneAt) - Date.parse(plain.startAt) === 60 * 60_000, JSON.stringify({ est: plain.estimatedMinutes, exp: plain.expectedDoneAt }))
  check('computeFirstConfirmAtMs / next 计算', typeof computeFirstConfirmAtMs(plain) === 'number' && computeNextConfirmAtMs({ confirmCount: 1 }, Date.parse('2026-12-27T10:00:00+08:00')) === Date.parse('2026-12-27T14:00:00+08:00'))
  check('dueConfirms 到点返回', scheduleStore.dueConfirms('u2', new Date(Date.parse(plain.nextConfirmAt) + 1000)).some((s) => s.id === plain.id))

  // 确认链：问 3 次 → 超时视为完成
  let askAt = new Date(Date.parse(plain.nextConfirmAt) + 1000)
  const asked1 = scheduleStore.markConfirmAsked('u2', plain.id, askAt)
  check('markConfirmAsked 第 1 次 → unconfirmed + confirmCount=1', asked1.status === 'unconfirmed' && asked1.confirmCount === 1 && !!asked1.nextConfirmAt, JSON.stringify(asked1))
  askAt = new Date(Date.parse(asked1.nextConfirmAt) + 1000)
  const asked2 = scheduleStore.markConfirmAsked('u2', plain.id, askAt)
  const asked3 = scheduleStore.markConfirmAsked('u2', plain.id, new Date(Date.parse(asked2.nextConfirmAt) + 1000))
  check('确认询问累计 3 次后不再问', asked3.confirmCount === MAX_CONFIRM_ASKS && scheduleStore.markConfirmAsked('u2', plain.id, new Date(Date.parse(asked3.nextConfirmAt) + 1000)) === null, JSON.stringify(asked3))
  const timedOut = scheduleStore.markConfirmTimeout('u2', plain.id, new Date(Date.parse(asked3.nextConfirmAt) + 1000))
  check('第 3 次后 24h 无回复 → 按规则视为完成', timedOut?.status === 'done' && timedOut.confirmSource === 'timeout', JSON.stringify(timedOut))

  // 跳过链：连续 3 次已知未完成 → 停止询问
  const skipItem = scheduleStore.create('u2', { title: '还没做的', startAt: startIso, estimatedMinutes: 10 })
  let skipAt = new Date(Date.parse(skipItem.nextConfirmAt) + 1000)
  const skip1 = scheduleStore.markConfirmSkipped('u2', skipItem.id, skipAt)
  check('markConfirmSkipped 顺延次日 10:00', skip1.confirmSkipCount === 1 && new Date(skip1.nextConfirmAt).getHours() === 10, JSON.stringify({ skip: skip1.confirmSkipCount, next: skip1.nextConfirmAt }))
  skipAt = new Date(Date.parse(skip1.nextConfirmAt) + 1000)
  const skip2 = scheduleStore.markConfirmSkipped('u2', skipItem.id, skipAt)
  const skip3 = scheduleStore.markConfirmSkipped('u2', skipItem.id, new Date(Date.parse(skip2.nextConfirmAt) + 1000))
  check('连续跳过 3 次停止询问', skip3.confirmStoppedAt && skip3.confirmSource === 'skipped' && skip3.nextConfirmAt === null, JSON.stringify(skip3))

  // autoComplete：到点自动完成，不询问
  const autoDone = scheduleStore.markAutoCompleted('u2', auto.id, new Date(Date.parse(auto.expectedDoneAt) + 1000))
  check('autoComplete 到结束时间自动完成', autoDone?.status === 'done' && autoDone.confirmSource === 'auto', JSON.stringify(autoDone))

  // not_done（问满 3 次后）
  const nd = scheduleStore.create('u2s', { title: '没做', startAt: startIso, estimatedMinutes: 10 })
  let ndAt = new Date(Date.parse(nd.nextConfirmAt) + 1000)
  for (let i = 0; i < 3; i += 1) {
    const cur = scheduleStore.get('u2s', nd.id)
    const a = scheduleStore.markConfirmAsked('u2s', nd.id, new Date(Date.parse(cur.nextConfirmAt) + 1000))
    ndAt = new Date(Date.parse(a.nextConfirmAt) + 1000)
  }
  const ndDone = scheduleStore.update('u2s', nd.id, { confirmReply: 'not_done' })
  check('问满 3 次后 confirmReply=not_done 停止询问', ndDone.status === 'unconfirmed' && ndDone.confirmSource === 'not-done' && ndDone.confirmStoppedAt, JSON.stringify(ndDone))

  // ---- 日程归档：记忆（30 条上限）+ 日程历史 ----
  const archiveStore = new ScheduleStore(path.join(tmp, 'data-arch'), { timezone: 'Asia/Shanghai' })
  const archMemory = new MemoryStore(path.join(tmp, 'data-arch'))
  const archDir = path.join(tmp, 'data-arch')
  for (let i = 0; i < 32; i += 1) {
    const it = archiveStore.create('ua', { title: `归档日程${i}`, startAt: startIso, estimatedMinutes: 5 })
    archiveStore.markDone('ua', it.id, `完成${i}`)
  }
  const sync1 = syncScheduleArchive({ scheduleStore: archiveStore, memory: archMemory, dataDir: archDir }, 'ua')
  const memSchedules = archMemory.list('ua').filter((m) => m.type === 'schedule')
  const historyFile = scheduleHistoryFile(archDir, 'ua')
  check('日程归档：长期记忆保留最近 30 条', memSchedules.length === 30, JSON.stringify(sync1))
  check('日程归档：超限写入日程历史.md', fs.existsSync(historyFile) && fs.readFileSync(historyFile, 'utf-8').includes('归档日程'), historyFile)
  check('日程归档：终态日程从日程表移出', archiveStore.list('ua', { includeDone: true, includeCancelled: true }).length === 0)
  const dupAdded = appendScheduleHistory(archDir, 'ua', [{ id: 'dup-1', title: '重复', startAt: startIso, status: 'done', doneAt: startIso, outcome: '', notes: '' }])
  const dupAdded2 = appendScheduleHistory(archDir, 'ua', [{ id: 'dup-1', title: '重复', startAt: startIso, status: 'done', doneAt: startIso, outcome: '', notes: '' }])
  check('appendScheduleHistory 按 id 去重', dupAdded === 1 && dupAdded2 === 0)

  // ---- 定时任务历史留档 ----
  appendCronRun(dataDir, 'u3', { at: '2026-12-26T12:00:00.000Z', taskId: 'cron-a', task: '任务A', summary: 'A', request: '跑 A', response: 'A 的结果' })
  appendCronRun(dataDir, 'u3', { at: '2026-12-26T13:00:00.000Z', taskId: 'cron-b', task: '任务B', summary: 'B', request: '跑 B', response: '', isError: true })
  const archA = readCronArchive(dataDir, 'u3', { taskId: 'cron-a', limit: 10 })
  const archAll = readCronArchive(dataDir, 'u3', { limit: 10 })
  check('cron 归档写入 jsonl 与 md', fs.existsSync(cronArchiveFile(dataDir, 'u3')) && fs.existsSync(cronHistoryFile(dataDir, 'u3')) && /任务A/.test(fs.readFileSync(cronHistoryFile(dataDir, 'u3'), 'utf-8')))
  check('readCronArchive 倒序 + 按 taskId 过滤', archAll.length === 2 && archAll[0].taskId === 'cron-b' && archA.length === 1 && archA[0].response === 'A 的结果')

  // ---- 调度器：确认回合 / 跳过 / autoComplete / cron 留档 ----
  const schedData = path.join(tmp, 'sched-data')
  const ss2 = new ScheduleStore(schedData, { timezone: 'Asia/Shanghai' })
  const cs2 = new CronStore(schedData, { timezone: 'Asia/Shanghai' })
  const ds2 = new DeliveryStore(schedData)
  const tickNow = new Date('2026-12-27T10:00:00+08:00')
  const sAsk = ss2.create('us', { title: '该问的日程', startAt: '2026-12-27 09:00', estimatedMinutes: 30 })
  const sSkip = ss2.create('us', { title: '该跳过的日程', startAt: '2026-12-27 09:00', estimatedMinutes: 30 })
  const sAuto = ss2.create('us', { title: '自动完成日程', startAt: '2026-12-27 09:00', expectedDoneAt: '2026-12-27 09:30', autoComplete: true })
  const cronJob = cs2.create('us', { id: 'cron-sched', prompt: '定时跑一下', summary: '定时跑一下', schedule: { type: 'daily', hour: 9, minute: 0 } })
  const cronData = JSON.parse(fs.readFileSync(path.join(schedData, 'users', 'us', 'cron.json'), 'utf-8'))
  cronData.items[0].nextRunAt = new Date(tickNow.getTime() - 1000).toISOString()
  fs.writeFileSync(path.join(schedData, 'users', 'us', 'cron.json'), JSON.stringify(cronData, null, 2))
  const convCalls = []
  const fakeConv = {
    runTurn: async ({ text }) => {
      convCalls.push(text)
      if (text.includes('该跳过的日程')) return { ok: true, message: { text: '[SILENT]' } }
      if (text.includes('该问的日程')) return { ok: true, message: { text: '主人，「该问的日程」做完了吗？' } }
      if (text.includes('定时跑一下')) return { ok: true, message: { text: '定时任务完成啦' }, runId: 'run-cron-1' }
      return { ok: true, message: { text: 'ok' } }
    },
  }
  const sched = new Scheduler({
    config: { scheduler: { timezone: 'Asia/Shanghai' } },
    auth: { users: [{ id: 'us' }] },
    scheduleStore: ss2,
    cronStore: cs2,
    deliveryStore: ds2,
    conversation: fakeConv,
    events: { hasClients: () => false, emit: () => {} },
    logger: { log: () => {}, error: () => {} },
  })
  await sched._tickUser('us', tickNow)
  const afterAsk = ss2.get('us', sAsk.id)
  const afterSkip = ss2.get('us', sSkip.id)
  const afterAuto = ss2.get('us', sAuto.id)
  check('调度器：确认回合发问并计 1 次', afterAsk.status === 'unconfirmed' && afterAsk.confirmCount === 1 && convCalls.some((t) => t.includes('该问的日程')), JSON.stringify(afterAsk))
  check('调度器：模型输出 [SILENT] → 跳过不计次数', afterSkip.status === 'unconfirmed' && afterSkip.confirmCount === 0 && afterSkip.confirmSkipCount === 1, JSON.stringify(afterSkip))
  check('调度器：autoComplete 自动完成不询问', afterAuto.status === 'done' && afterAuto.confirmSource === 'auto' && !convCalls.some((t) => t.includes('【日程完成确认】') && t.includes('自动完成日程')))
  const cronArch = readCronArchive(schedData, 'us', { taskId: 'cron-sched' })
  check('调度器：定时任务运行后写留档', cronArch.length === 1 && cronArch[0].response === '定时任务完成啦' && cronArch[0].request === '定时跑一下', JSON.stringify(cronArch))
  check('调度器：确认询问进入投递队列', ds2.pending('us').some((d) => d.kind === 'schedule-confirm' && d.content.includes('该问的日程')))

  // ---- Prompt 注入（动态上下文走用户消息前缀，system prompt 保持跨轮稳定以利缓存） ----
  const prompt = buildSystemPrompt({
    root: ROOT,
    dataDir,
    userId: 'u1',
    memoryText: '',
    toolHints: [
      { name: 'state', description: '心情状态机' },
      { name: 'user_context', description: '主人状态' },
      { name: 'schedule.list', description: '列出日程' },
    ],
    voiceReply: false,
  })
  const turnCtx = buildTurnContext({
    userId: 'u1',
    channel: 'app',
    devices: [],
    now: new Date('2026-12-27T01:15:00+08:00'),
    stateLine: '【内部状态｜只用于语气】心情：平静',
    userContextLine: '【主人状态】位置 北京市·昌平区｜活动 写代码',
  })
  check('动态上下文（主人状态/内部状态/时间）走用户消息前缀', turnCtx.includes('【主人状态】位置 北京市·昌平区') && turnCtx.includes('【内部状态｜只用于语气】') && /时间：/.test(turnCtx), turnCtx.slice(0, 300))
  check('system prompt 不含动态内容（跨轮稳定）', !prompt.includes('【主人状态】位置') && !prompt.includes('心情：平静') && !/时间：/.test(prompt))
  check('system prompt 含心情/主人状态/日程指引', /## 心情状态/.test(prompt) && /## 主人状态/.test(prompt) && /## 日程/.test(prompt) && /confirmReply="done"/.test(prompt))
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1

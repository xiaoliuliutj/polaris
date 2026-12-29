/**
 * 上下文彩条 + 压缩上下文冒烟（秒级，不启动服务、不请求网络）：
 *   - estimateContextUsage / resolveContextWindow 分类估算
 *   - ContextStore：读写 / 压缩后快照（pendingCompact、消息分类改为摘要预估）
 *   - ConversationService.compactSession：摘要落会话 meta、旧消息不再进模型上下文、handoff 注入系统提示
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ContextStore, estimateContextUsage, resolveContextWindow, DEFAULT_CONTEXT_WINDOW } from '../service/core/context-store.mjs'
import { SessionStore } from '../service/core/session-store.mjs'
import { MemoryStore } from '../service/core/memory-store.mjs'
import { ConversationService } from '../service/core/conversation.mjs'

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-ctx-'))
try {
  // ---- 估算 ----
  check('上下文窗口：合法配置优先，否则默认', resolveContextWindow(500000) === 500000 && resolveContextWindow(0, 2000000, 300000) === 300000 && resolveContextWindow() === DEFAULT_CONTEXT_WINDOW)
  const est = estimateContextUsage({ systemChars: 3000, memoryChars: 600, toolChars: 4000, messageChars: 3000, maxTokens: 100000 })
  const byId = Object.fromEntries(est.categories.map((c) => [c.id, c]))
  check('估算：分类 id 完整且含空闲', ['system_prompt', 'messages', 'mcp_tools', 'memory_files', 'free_space'].every((id) => byId[id]) && byId.free_space.kind === 'free')
  check('估算：token 拆分合理（记忆从系统里拆出）', byId.memory_files.tokens === 200 && byId.system_prompt.tokens === 800 && byId.mcp_tools.tokens === 1000 && byId.messages.tokens === 1000, JSON.stringify(byId))
  check('估算：总量 = 各类之和 + 空闲 = 窗口', est.totalTokens === 3000 && byId.free_space.tokens === 97000 && est.estimated === true)
  const real = estimateContextUsage({ totalTokens: 5000, systemChars: 3000, memoryChars: 600, toolChars: 4000, maxTokens: 100000 })
  check('真实 usage 约束分类求和', real.totalTokens === 5000 && real.estimated === false && real.categories.reduce((s, c) => s + c.tokens, 0) === 100000)

  // ---- ContextStore ----
  const store = new ContextStore(tmp)
  check('无快照时 read 返回 null', store.read('u1', 'default') === null)
  const saved = store.write('u1', 'default', { ...est, pendingCompact: false })
  check('写入并读回', saved.sessionId === 'default' && store.read('u1', 'default')?.totalTokens === est.totalTokens)
  const compactedCtx = store.markCompacted('u1', 'default', { handoffChars: 500 })
  const mById = Object.fromEntries(compactedCtx.categories.map((c) => [c.id, c]))
  check('压缩后快照：pendingCompact + 消息分类按摘要预估', compactedCtx.pendingCompact === true && mById.messages.tokens === 200 && compactedCtx.totalTokens === mById.system_prompt.tokens + 200 + mById.mcp_tools.tokens + mById.memory_files.tokens, JSON.stringify(mById))

  // ---- ConversationService 压缩 + 后续回合 ----
  const sessions = new SessionStore(tmp)
  const memory = new MemoryStore(tmp)
  const contextStore = new ContextStore(tmp)
  const calls = []
  let forceSilent = false
  let compactResponses = []
  let compactDelay = 0
  const stubModel = {
    id: 'stub',
    async complete({ system, messages, maxTokens }) {
      calls.push({ system, messages, maxTokens })
      if (String(system).includes('对话压缩助手')) {
        if (compactDelay) await new Promise((resolve) => setTimeout(resolve, compactDelay))
        if (compactResponses.length) return compactResponses.shift()
      }
      if (String(system).includes('对话压缩助手')) return { text: '交接摘要：用户喜欢猫，明天要买猫粮', toolCalls: [], usage: { input: 120, output: 20 } }
      if (forceSilent) return { text: '[SILENT]', toolCalls: [], usage: { input: 50, output: 5 } }
      return { text: '好的', toolCalls: [], usage: { input: 300, output: 25 } }
    },
  }
  const config = {
    agent: { engine: 'custom', maxToolCalls: 10, maxHistoryMessages: 20, maxContextChars: 20000, turnTimeoutMs: 5000, modelTimeoutMs: 5000, requireApprovalTools: [] },
    model: { provider: 'mock', baseUrl: '', model: 'mock-echo', apiKeyEnv: 'POLARIS_MODEL_KEY', maxTokens: 2048, stream: false, contextWindow: 200000 },
  }
  const conv = new ConversationService({
    config,
    root: tmp,
    dataDir: tmp,
    sessions,
    memory,
    model: stubModel,
    contextStore,
    tools: { schemas: () => [{ name: 'echo', description: 'test', inputSchema: {} }], hints: () => [] },
    devices: { snapshot: () => [], releaseRun: () => {} },
    getUserRole: () => 'owner',
  })

  const t1 = await conv.runTurn({ userId: 'u1', sessionId: 'default', text: '记住我喜欢猫' })
  check('首轮对话完成并写入上下文快照', t1.ok === true && contextStore.read('u1', 'default')?.totalTokens === 325, JSON.stringify(contextStore.read('u1', 'default')))
  await conv.runTurn({ userId: 'u1', sessionId: 'default', text: '明天提醒我买猫粮' })
  check('压缩前上下文不是 pendingCompact', contextStore.read('u1', 'default')?.pendingCompact === false)

  const comp = await conv.compactSession('u1', 'default')
  check('手动压缩成功', comp.ok === true && comp.partial === false && comp.compactedUpto > 0, JSON.stringify(comp))
  const meta = sessions.get('u1', 'default')
  check('摘要写入会话 meta 且 rotate Agent 会话', meta.handoff === '交接摘要：用户喜欢猫，明天要买猫粮' && meta.compactedSeq === comp.compactedUpto && meta.agentSessionId === null, JSON.stringify({ handoff: meta.handoff, compactedSeq: meta.compactedSeq }))
  check('压缩后上下文快照 pendingCompact', comp.context?.pendingCompact === true && contextStore.read('u1', 'default')?.pendingCompact === true)
  const compAgain = await conv.compactSession('u1', 'default')
  const appendCompactPair = (suffix, sessionId = 'default', userId = 'u1') => {
    sessions.append(userId, sessionId, { type: 'user', role: 'user', text: `压缩测试用户 ${suffix}` })
    sessions.append(userId, sessionId, { type: 'assistant', role: 'assistant', text: `压缩测试助手 ${suffix}` })
  }
  const compactCalls = () => calls.filter((call) => String(call.system || '').includes('对话压缩助手'))

  check('没有新消息再压缩明确报错', compAgain.ok === false && /没有可压缩/.test(compAgain.error))

  calls.length = 0
  const t2 = await conv.runTurn({ userId: 'u1', sessionId: 'default', text: '今天天气怎么样' })
  // Mood settlement is intentionally asynchronous and makes a second model
  // call. Select the conversation call instead of relying on array order.
  const lastCall = [...calls].reverse().find((call) => String(call.system || '').startsWith('# Polaris')) || {}
  const historyText = JSON.stringify(lastCall.messages || [])
  check('压缩后旧消息不再进入模型上下文', t2.ok === true && historyText.includes('今天天气怎么样') && !historyText.includes('记住我喜欢猫') && !historyText.includes('明天提醒我买猫粮'), historyText.slice(0, 300))
  check('handoff 摘要注入系统提示', String(lastCall.system || '').includes('## 之前对话的压缩摘要') && String(lastCall.system || '').includes('交接摘要：用户喜欢猫'))
  check('新回合覆盖 pendingCompact 恢复实时统计', contextStore.read('u1', 'default')?.pendingCompact === false && contextStore.read('u1', 'default')?.totalTokens === 325)
  check('聊天记录仍保留（不删除历史）', sessions.history('u1', 'default', { limit: 0 }).some((m) => m.text === '记住我喜欢猫'))

  // ---- 会话级记忆快照：会话内写记忆不改 system prompt（缓存稳定），压缩后才刷新 ----
  const snapBefore = sessions.get('u1', 'default').memorySnapshot
  check('回合后写入会话级记忆快照', !!snapBefore && typeof snapBefore.text === 'string' && String(snapBefore.stamp || '').startsWith(`${meta.compactedSeq}|`), JSON.stringify(snapBefore && snapBefore.stamp))
  memory.add('u1', { type: 'fact', content: '会话内新增的记忆标记MEM_SNAP_TEST' })
  calls.length = 0
  const t3 = await conv.runTurn({ userId: 'u1', sessionId: 'default', text: '下一句' })
  const sys3 = String((calls[calls.length - 1] || {}).system || '')
  check('会话内写记忆不改 system prompt（前缀缓存不被打断）', t3.ok === true && !sys3.includes('MEM_SNAP_TEST'), sys3.includes('MEM_SNAP_TEST') ? 'system 里出现了新记忆' : '')
  const comp2 = await conv.compactSession('u1', 'default')
  calls.length = 0
  const t4 = await conv.runTurn({ userId: 'u1', sessionId: 'default', text: '压缩后再问' })
  const sys4 = String(([...calls].reverse().find((call) => String(call.system || '').startsWith('# Polaris')) || {}).system || '')
  check('压缩换挡后记忆快照刷新（新记忆进入 system prompt）', comp2.ok === true && t4.ok === true && sys4.includes('MEM_SNAP_TEST'))

  // ---- 内部回合（device-event）静默：不写消息流、不返回 message（App 不会弹 [SILENT] 通知）----
  calls.length = 0
  appendCompactPair('retry')
  compactResponses = [
    { text: '', raw: { stop_reason: 'max_tokens', content: [{ type: 'thinking' }] }, usage: { output: 7 } },
    { text: '重试摘要', raw: { stop_reason: 'end_turn', content: [{ type: 'text' }] }, usage: { output: 9 } },
  ]
  const retryComp = await conv.compactSession('u1', 'default')
  check('空摘要只重试一次且压缩预算为 8192', retryComp.ok === true && compactCalls().length === 2 && compactCalls().every((call) => call.maxTokens === 8192), JSON.stringify(compactCalls().map((call) => call.maxTokens)))

  appendCompactPair('empty')
  compactResponses = [
    { text: '', raw: { stop_reason: 'tool_use', content: [{ type: 'tool_use' }] }, usage: { output: 11 } },
    { text: '', raw: { stop_reason: 'end_turn', content: [{ type: 'text' }] }, usage: { output: 13 } },
  ]
  let compactWarning = ''
  const originalWarn = console.warn
  console.warn = (...args) => { compactWarning = args.join(' ') }
  let emptyComp
  try { emptyComp = await conv.compactSession('u1', 'default') } finally { console.warn = originalWarn }
  check('连续空摘要失败并记录诊断字段', emptyComp.ok === false && emptyComp.error === '模型没有返回摘要' && compactCalls().length === 4 && /userId=u1/.test(compactWarning) && /sessionId=default/.test(compactWarning) && /stop_reason=end_turn/.test(compactWarning) && /content_types=text/.test(compactWarning) && /output_tokens=13/.test(compactWarning), compactWarning)

  appendCompactPair('dedupe')
  calls.length = 0
  compactDelay = 20
  compactResponses = [{ text: '并发摘要', raw: { stop_reason: 'end_turn', content: [{ type: 'text' }] }, usage: { output: 5 } }]
  const compactP1 = conv.compactSession('u1', 'default')
  const compactP2 = conv.compactSession('u1', 'default')
  const [dedupeOne, dedupeTwo] = await Promise.all([compactP1, compactP2])
  compactDelay = 0
  check('同一会话并发压缩复用 Promise 且模型只调用一次', compactP1 === compactP2 && dedupeOne.ok === true && dedupeTwo.ok === true && compactCalls().length === 1, JSON.stringify({ samePromise: compactP1 === compactP2, calls: compactCalls().length }))

  appendCompactPair('default-session-isolation')
  appendCompactPair('other-session', 'other')
  calls.length = 0
  compactDelay = 20
  compactResponses = [
    { text: '默认会话摘要', raw: { stop_reason: 'end_turn', content: [{ type: 'text' }] }, usage: { output: 5 } },
    { text: '独立会话摘要', raw: { stop_reason: 'end_turn', content: [{ type: 'text' }] }, usage: { output: 6 } },
  ]
  const defaultSessionPromise = conv.compactSession('u1', 'default')
  const otherSessionPromise = conv.compactSession('u1', 'other')
  const [defaultSessionResult, otherSessionResult] = await Promise.all([defaultSessionPromise, otherSessionPromise])
  compactDelay = 0
  check('不同会话并发压缩互不共享结果', defaultSessionPromise !== otherSessionPromise && defaultSessionResult.ok && otherSessionResult.ok && compactCalls().length === 2, JSON.stringify({ calls: compactCalls().length, samePromise: defaultSessionPromise === otherSessionPromise }))

  appendCompactPair('first-user-isolation', 'shared-name', 'u1')
  appendCompactPair('second-user-isolation', 'shared-name', 'u2')
  calls.length = 0
  compactDelay = 20
  compactResponses = [
    { text: '用户一摘要', raw: { stop_reason: 'end_turn', content: [{ type: 'text' }] }, usage: { output: 5 } },
    { text: '用户二摘要', raw: { stop_reason: 'end_turn', content: [{ type: 'text' }] }, usage: { output: 6 } },
  ]
  const firstUserPromise = conv.compactSession('u1', 'shared-name')
  const secondUserPromise = conv.compactSession('u2', 'shared-name')
  const [firstUserResult, secondUserResult] = await Promise.all([firstUserPromise, secondUserPromise])
  compactDelay = 0
  check('不同用户同名会话并发压缩互不共享结果', firstUserPromise !== secondUserPromise && firstUserResult.ok && secondUserResult.ok && compactCalls().length === 2, JSON.stringify({ calls: compactCalls().length, samePromise: firstUserPromise === secondUserPromise }))

  appendCompactPair('truncate')
  compactResponses = [{ text: 'x'.repeat(20001), raw: { stop_reason: 'end_turn', content: [{ type: 'text' }] }, usage: { output: 20 } }]
  const truncationComp = await conv.compactSession('u1', 'default')
  check('摘要截断后长度不超过字符上限', truncationComp.ok === true && sessions.get('u1', 'default').handoff.length === 20000, String(sessions.get('u1', 'default').handoff.length))
  forceSilent = true
  const histBefore = sessions.history('u1', 'default', { limit: 1000 }).length
  const silentRes = await conv.runTurn({ userId: 'u1', sessionId: 'default', text: '【短信监控】测试静默', channel: 'device-event' })
  forceSilent = false
  const histAfter = sessions.history('u1', 'default', { limit: 1000 }).length
  check('device-event 静默回合不写消息、不返回 message', silentRes.ok === true && !silentRes.message && histAfter === histBefore, JSON.stringify({ ok: silentRes.ok, message: silentRes.message, histBefore, histAfter }))

  // ---- 记忆渲染：重要类型在前；项目文件去重（留最新）+ 按最近倒序 ----
  const mf = path.join(tmp, 'memtest', 'users', 'u9', 'memory', 'long-term.jsonl')
  fs.mkdirSync(path.dirname(mf), { recursive: true })
  fs.writeFileSync(mf, [
    { id: 'm1', type: 'project_file', content: '旧文件A', refs: ['file:A'], lastMentioned: '2026-12-01T00:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
    { id: 'm2', type: 'project_file', content: '新文件A', refs: ['file:A'], lastMentioned: '2026-12-20T00:00:00Z', createdAt: '2026-12-20T00:00:00Z' },
    { id: 'm3', type: 'project_file', content: '文件B', refs: ['file:B'], lastMentioned: '2026-12-10T00:00:00Z', createdAt: '2026-12-10T00:00:00Z' },
    { id: 'm4', type: 'schedule', content: '日程归档', refs: ['schedule:s1'], lastMentioned: '2026-12-01T00:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n')
  const memR = new MemoryStore(path.join(tmp, 'memtest'))
  const rendered = memR.render('u9', { maxChars: 4000 })
  check('记忆渲染：日程等重要类型排在项目文件前', rendered.includes('## 日程') && rendered.indexOf('## 日程') < rendered.indexOf('## 项目文件'), rendered)
  check('记忆渲染：项目文件去重留最新 + 最近倒序', !rendered.includes('旧文件A') && rendered.indexOf('新文件A') >= 0 && rendered.indexOf('新文件A') < rendered.indexOf('文件B'), rendered)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1

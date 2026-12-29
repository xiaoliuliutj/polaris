/**
 * 子代理冒烟（不启动服务）：
 *   派单 → OpenAI 兼容工具循环（读/写文件）→ 独立 git worktree + 分支 + commit
 *   → status / review(pass·reject 返工·上限失败) → cancel
 *   → quota_exhausted（没额度退化信号）/ 未配置 → 路径越界与受保护文件拦截
 *   → 工具注册（ownerOnly）与系统提示路由指引
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { SubagentService } from '../service/core/subagent.mjs'
import { SessionStore } from '../service/core/session-store.mjs'
import { ToolRegistry } from '../service/core/tools.mjs'
import { FileStore } from '../service/core/files.mjs'
import { buildSystemPrompt } from '../service/core/prompt.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-subagent-'))
const dataDir = path.join(tmp, 'data')
const repo = path.join(tmp, 'repo')
fs.mkdirSync(repo, { recursive: true })

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

// 临时 git 仓库
fs.writeFileSync(path.join(repo, 'README.md'), '# Demo\n')
execFileSync('git', ['-C', repo, 'init', '-q'])
execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@local', 'add', '-A'])
execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', 'init'])

// ── 本地假 OpenAI 兼容服务 ────────────────────────────────────────────────────
const calls = []
const server = http.createServer((req, res) => {
  req.on('error', () => {})
  res.on('error', () => {})
  if (req.method !== 'POST' || !(req.url || '').endsWith('/chat/completions')) {
    res.writeHead(404)
    res.end('not found')
    return
  }
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    let json = {}
    try { json = JSON.parse(body || '{}') } catch {}
    calls.push({ model: json.model, messages: json.messages || [], response_format: json.response_format })
    const send = (status, obj) => {
      try {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(obj))
      } catch {}
    }
    const model = json.model
    if (model === 'quota-model') {
      send(429, { error: { message: 'You exceeded your current quota (insufficient_quota)', type: 'insufficient_quota' } })
      return
    }
    if (model === 'slow-model') {
      setTimeout(() => send(200, { choices: [{ message: { role: 'assistant', content: 'slow done' } }] }), 3000)
      return
    }
    const msgs = Array.isArray(json.messages) ? json.messages : []
    // 独立 reviewer profile 请求：根据任务内容返回结构化 verdict。
    if (msgs.some((m) => m.role === 'system' && String(m.content || '').includes('审核代理'))) {
      const userText = msgs.filter((m) => m.role === 'user').map((m) => String(m.content || '')).join('\n')
      const reject = userText.includes('自动验收不通过')
      const verdictObj = reject
        ? { verdict: 'reject', feedback: 'README 里没看到要求的那行' }
        : { verdict: 'pass', feedback: '改动符合验收标准' }
      send(200, { choices: [{ message: { role: 'assistant', content: JSON.stringify(verdictObj) } }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
      return
    }
    const toolMsgs = msgs.filter((m) => m.role === 'tool')
    let message
    if (toolMsgs.length === 0) {
      message = {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_read', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'README.md' }) } }],
      }
    } else if (toolMsgs.length === 1) {
      message = {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_write',
          type: 'function',
          function: { name: 'write_file', arguments: JSON.stringify({ path: 'README.md', content: '# Demo\n\nupdated by subagent\n' }) },
        }],
      }
    } else {
      message = { role: 'assistant', content: '已修改 README.md，写入 updated by subagent。' }
    }
    send(200, { choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`

const env = { SUBAGENT_TEST_KEY: 'sk-subagent-test' }
const mkService = (model, extra = {}) => new SubagentService({
  config: { subagent: { executor: 'api', baseUrl, model, apiKeyEnv: 'SUBAGENT_TEST_KEY', timeoutMs: 30000, autoReview: false, autoMerge: false, notify: false } },
  dataDir,
  env,
  logger: { error() {} },
  ...extra,
})

async function waitTerminal(service, userId, taskId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const t = service.status(userId, taskId)
    if (!['queued', 'running'].includes(t.status) && !t.postProcessing) return t.status
    await new Promise((r) => setTimeout(r, 100))
  }
  return service.status(userId, taskId).status
}

try {
  const service = mkService('fake-gpt')

  // 阶段闸门：auto-evolve 必须等当天 selfcheck 及其全部任务完成。
  const gateUser = 'u-stage-gate'
  const gateWorkspace = path.join(dataDir, 'users', gateUser, 'workspace')
  fs.mkdirSync(gateWorkspace, { recursive: true })
  const gateService = mkService('fake-gpt', {
    config: { subagent: { executor: 'api', baseUrl, model: 'fake-gpt', apiKeyEnv: 'SUBAGENT_TEST_KEY', timeoutMs: 30000, autoReview: false, autoMerge: false, notify: false, profiles: { 'auto-evolve': {} } } },
  })
  const stateFile = path.join(gateWorkspace, 'selfcheck-state.json')
  const gateArgs = { goal: '闸门测试', workdir: repo, profile: 'auto-evolve', waitSeconds: 0 }
  const beforeGate = gateService.list(gateUser).length
  const noCheck = await gateService.dispatch(gateUser, gateArgs)
  check('当天未跑自检时 auto-evolve 延后', noCheck.deferred === true && !!noCheck.reason && !!noCheck.hint && gateService.list(gateUser).length === beforeGate, JSON.stringify(noCheck))
  const explicitManualAuto = await gateService.dispatch(gateUser, { ...gateArgs, origin: 'manual' })
  check('显式 manual + auto-evolve profile 绕过阶段闸门', /^sub_/.test(explicitManualAuto.taskId || ''), JSON.stringify(explicitManualAuto))
  if (explicitManualAuto.taskId) gateService.cancel(gateUser, explicitManualAuto.taskId, { reason: 'smoke 清理' })
  fs.writeFileSync(stateFile, JSON.stringify({ date: gateService._today(), status: 'done', taskIds: ['selfcheck-still-running'] }))
  gateService._save(gateUser, { taskId: 'selfcheck-still-running', userId: gateUser, status: 'running', createdAt: new Date().toISOString() })
  const beforeRunningCheck = gateService.list(gateUser).length
  const runningCheck = await gateService.dispatch(gateUser, gateArgs)
  check('自检任务仍在运行时 auto-evolve 延后', runningCheck.deferred === true && gateService.list(gateUser).length === beforeRunningCheck, JSON.stringify(runningCheck))
  gateService._save(gateUser, { taskId: 'selfcheck-still-running', status: 'completed' })
  const allowed = await gateService.dispatch(gateUser, gateArgs)
  check('自检任务进入终态后 auto-evolve 放行', /^sub_/.test(allowed.taskId || ''), JSON.stringify(allowed))
  const selfcheckAllowed = await gateService.dispatch(gateUser, { ...gateArgs, origin: 'selfcheck' })
  const manualAllowed = await gateService.dispatch(gateUser, { ...gateArgs, profile: 'default', origin: 'manual' })
  check('selfcheck/manual 来源不受闸门限制', /^sub_/.test(selfcheckAllowed.taskId || '') && /^sub_/.test(manualAllowed.taskId || ''))
  for (const task of [allowed, selfcheckAllowed, manualAllowed]) if (task.taskId) gateService.cancel(gateUser, task.taskId, { reason: 'smoke 清理' })

  // 1. 派单 → 工具循环改代码 → 完成
  const d1 = await service.dispatch('u1', {
    goal: '改 README 加一行说明',
    workdir: repo,
    acceptance: ['README.md 包含 updated by subagent'],
    waitSeconds: 10,
  })
  const codingPrompt = calls.find((call) => call.messages.some((m) => m.role === 'system' && String(m.content || '').includes('隔离的 git worktree')))?.messages.find((m) => m.role === 'system')?.content || ''
  check('子代理系统提示包含编码纪律', /最小改动/.test(codingPrompt) && /严守任务范围/.test(codingPrompt)
    && /不写空 catch/.test(codingPrompt) && /不按单个样例/.test(codingPrompt) && /未完成项/.test(codingPrompt), codingPrompt)
  check('dispatch 返回 taskId 且完成', /^sub_/.test(d1.taskId || '') && d1.status === 'completed', JSON.stringify(d1))
  check('子代理走独立分支 + worktree', String(d1.branch || '').startsWith('subagent/') && !!d1.worktree && /worktrees/.test(d1.worktree), JSON.stringify({ branch: d1.branch, worktree: d1.worktree }))
  check('README 已改并 commit', fs.readFileSync(path.join(d1.worktree, 'README.md'), 'utf8').includes('updated by subagent') && !!d1.result?.commit && /README\.md/.test(d1.result.diffStat || ''), JSON.stringify(d1.result))
  check('主仓库 README 未被改动（隔离）', fs.readFileSync(path.join(repo, 'README.md'), 'utf8') === '# Demo\n')
  const branchList = execFileSync('git', ['-C', repo, 'branch', '--list', 'subagent/*'], { encoding: 'utf8' })
  check('分支在仓库中可见', branchList.includes(d1.branch))
  check('工具循环发生了读/写两次调用', calls.length >= 3 && calls[0].messages.some((m) => m.role === 'system'))

  const st = service.status('u1', d1.taskId)
  check('status 返回任务书与日志尾部', st.brief.goal === '改 README 加一行说明' && Array.isArray(st.log) && st.log.length > 0)

  // 2. review pass
  const rv = await service.review('u1', d1.taskId, { verdict: 'pass', feedback: 'OK' })
  check('review pass 记录', rv.review?.verdict === 'pass' && rv.status === 'completed')

  // 3. review reject → 返工 → 再次 reject → 上限失败
  const d2 = await service.dispatch('u1', { goal: '第二个任务', workdir: repo, waitSeconds: 10 })
  check('第二个任务完成', d2.status === 'completed')
  const rj1 = await service.review('u1', d2.taskId, { verdict: 'reject', feedback: '还差一点' })
  check('reject 触发返工重新入队', ['queued', 'running', 'completed'].includes(rj1.status), JSON.stringify(rj1))
  const st2 = await waitTerminal(service, 'u1', d2.taskId, 10000)
  const t2 = service.status('u1', d2.taskId)
  check('返工后第二次完成（attempts=2）', st2 === 'completed' && t2.attempts === 2, JSON.stringify({ st2, attempts: t2.attempts }))
  const rj2 = await service.review('u1', d2.taskId, { verdict: 'reject', feedback: '还是不行' })
  check('返工上限 2 次后失败', rj2.status === 'failed' && rj2.error?.code === 'SUBAGENT_REVIEW_REJECTED', JSON.stringify(rj2))

  // 4. 没额度 → quota_exhausted（退化信号）
  const qService = mkService('quota-model')
  const qd = await qService.dispatch('u1', { goal: '额度测试', workdir: repo, waitSeconds: 10 })
  check('没额度返回 quota_exhausted', qd.status === 'quota_exhausted' && qd.quotaExhausted === true && /额度|quota/i.test(qd.error?.message || ''), JSON.stringify(qd))

  // 5. 未配置 → failed / SUBAGENT_NOT_CONFIGURED
  const nService = new SubagentService({ config: { subagent: { executor: 'api' } }, dataDir, env: {}, logger: { error() {} } })
  const nd = await nService.dispatch('u1', { goal: '未配置测试', workdir: repo, waitSeconds: 10 })
  check('未配置时标 SUBAGENT_NOT_CONFIGURED', nd.status === 'failed' && nd.error?.code === 'SUBAGENT_NOT_CONFIGURED' && nd.quotaExhausted === false, JSON.stringify(nd))

  // 6. cancel 执行中的任务
  const cService = mkService('slow-model')
  const cd = await cService.dispatch('u1', { goal: '取消测试', workdir: repo, waitSeconds: 0 })
  const cc = cService.cancel('u1', cd.taskId)
  await new Promise((r) => setTimeout(r, 300))
  const cs = cService.status('u1', cd.taskId)
  check('cancel 取消执行中任务并保持 cancelled', cc.status === 'cancelled' && cs.status === 'cancelled' && cs.cancellation?.source === 'user' && /用户主动取消/.test(cs.cancellation?.reason || '') && cs.outcome?.stage === 'cancellation', JSON.stringify({ cd: cd.status, cc: cc.status, cs: cs.status, cancellation: cs.cancellation, outcome: cs.outcome }))

  // 6.1 服务 drain/shutdown 取消任务时记录系统原因
  const systemCancelService = mkService('slow-model')
  const systemQueued = await systemCancelService.dispatch('u1', { goal: '系统取消测试', workdir: repo, waitSeconds: 0 })
  systemCancelService.stop('部署重启，任务被系统取消')
  const systemCancelled = systemCancelService.status('u1', systemQueued.taskId)
  check('系统取消记录服务停止原因', systemCancelled.status === 'cancelled' && systemCancelled.cancellation?.source === 'system' && /部署重启/.test(systemCancelled.cancellation?.reason || '') && systemCancelled.outcome?.reason?.code === 'SYSTEM_CANCELLED', JSON.stringify(systemCancelled))

  // 6.5 Codex CLI 执行体（假 codex 脚本冒烟）
  // Run the fake CLI through Node itself so the same fixture works on Windows,
  // where a .cjs file with a shebang is not a directly spawnable executable.
  const fakeCodex = path.join(repo, 'exec')
  fs.writeFileSync(fakeCodex, `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
if (process.env.FAKE_CODEX_ARGS_LOG) { try { require('node:fs').appendFileSync(process.env.FAKE_CODEX_ARGS_LOG, JSON.stringify(args) + '\\n') } catch {} }
const ci = args.indexOf('-C')
const cd = ci >= 0 ? args[ci + 1] : process.cwd()
const oi = args.indexOf('-o')
const outFile = oi >= 0 ? args[oi + 1] : ''
let prompt = ''
process.stdin.on('data', (c) => { prompt += c })
process.stdin.on('end', () => {
  const mode = process.env.FAKE_CODEX_MODE || 'ok'
  if (mode === 'quota') { process.stderr.write('error: 429 insufficient_quota quota exceeded\\n'); process.exit(1) }
  if (mode === 'slow') { setTimeout(() => { process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n'); process.exit(0) }, 15000); return }
  fs.writeFileSync(path.join(cd, '.codex-prompt.txt'), prompt)
  fs.writeFileSync(path.join(cd, 'README.md'), '# Demo\\n\\nupdated by codex\\n')
  if (outFile) fs.writeFileSync(outFile, '已修改 README.md（codex 子代理）')
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'fake-thread-1' }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution' } }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }) + '\\n')
  process.exit(0)
})
`)
  execFileSync('git', ['-C', repo, 'add', 'exec'])
  execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', 'add fake codex fixture'])
  const mkCodex = (extraEnv = {}) => new SubagentService({
    config: { subagent: { executor: 'codex', codexBin: process.execPath, timeoutMs: 30000, autoReview: false, autoMerge: false, notify: false } },
    dataDir,
    env: { ...env, ...extraEnv },
    logger: { error() {} },
  })

  const codexArgsLog = path.join(tmp, 'codex-args.jsonl')
  const xService = mkCodex({ FAKE_CODEX_ARGS_LOG: codexArgsLog })
  const xd = await xService.dispatch('u1', { goal: '用 codex 改 README', workdir: repo, acceptance: ['README 含 codex'], waitSeconds: 10 })
  check('codex 执行体完成并带摘要', xd.status === 'completed' && /codex/i.test(xd.result?.summary || ''), JSON.stringify(xd))
  check('codex 在 worktree 改 README 并 commit', fs.readFileSync(path.join(xd.worktree, 'README.md'), 'utf8').includes('updated by codex') && !!xd.result?.commit && /README\.md/.test(xd.result?.diffStat || ''), JSON.stringify(xd.result))
  check('codex 从 stdin 收到任务书', fs.readFileSync(path.join(xd.worktree, '.codex-prompt.txt'), 'utf8').includes('用 codex 改 README'))
  check('codex 任务后主仓库仍未受影响', fs.readFileSync(path.join(repo, 'README.md'), 'utf8') === '# Demo\n')

  // 常驻待命：profile 记录 codex 线程与 worktree；每个任务用独立 worktree，
  // codex exec resume 会沿用线程旧 cwd，所以 worktree 变了必须重新起线程（不能 resume）
  const profileFile = path.join(dataDir, 'users', 'u1', 'subagents', 'profiles', 'default.json')
  let savedProfile = {}
  try { savedProfile = JSON.parse(fs.readFileSync(profileFile, 'utf8')) } catch {}
  check('codex 常驻线程已记录', savedProfile.threadId === 'fake-thread-1' && savedProfile.worktree === xd.worktree, JSON.stringify(savedProfile))
  const xd2 = await xService.dispatch('u1', { goal: '第二个 codex 任务', workdir: repo, waitSeconds: 10 })
  const codexArgLines = fs.readFileSync(codexArgsLog, 'utf8').trim().split('\n').map((l) => { try { return JSON.parse(l) } catch { return [] } })
  const wtResetLog = (xService.status('u1', xd2.taskId).log || []).some((e) => e.type === 'codex_thread_worktree_reset')
  check('换 worktree 后不 resume，重新起线程', xd2.status === 'completed' && wtResetLog && codexArgLines.every((a) => !a.includes('resume')), JSON.stringify({ wtResetLog, codexArgLines }))

  // 多子代理扩展接口：profiles 档位 + 未知档位报错
  let unknownProfileErr = ''
  try { await xService.dispatch('u1', { goal: 'x', workdir: repo, profile: 'nope', waitSeconds: 0 }) } catch (err) { unknownProfileErr = String(err?.message || err) }
  check('未知子代理档位报错', /未知子代理档位/.test(unknownProfileErr), unknownProfileErr)
  const pService = new SubagentService({
    config: { subagent: { executor: 'api', baseUrl, model: 'fake-gpt', apiKeyEnv: 'SUBAGENT_TEST_KEY', timeoutMs: 30000, autoReview: false, autoMerge: false, notify: false, profiles: { alt: { executor: 'codex', codexBin: process.execPath } } } },
    dataDir,
    env,
    logger: { error() {} },
  })
  const pd = await pService.dispatch('u2', { goal: '档位测试', workdir: repo, profile: 'alt', waitSeconds: 10 })
  check('profiles 档位可派单（覆盖 executor）', pd.status === 'completed' && pd.profile === 'alt', JSON.stringify(pd))

  const xq = mkCodex({ FAKE_CODEX_MODE: 'quota' })
  const xqd = await xq.dispatch('u1', { goal: 'codex 额度测试', workdir: repo, waitSeconds: 10 })
  check('codex 没额度 → quota_exhausted', xqd.status === 'quota_exhausted' && xqd.quotaExhausted === true, JSON.stringify(xqd))

  const xc = mkCodex({ FAKE_CODEX_MODE: 'slow' })
  const xcd = await xc.dispatch('u1', { goal: 'codex 取消测试', workdir: repo, waitSeconds: 0 })
  await new Promise((r) => setTimeout(r, 100))
  const xcc = xc.cancel('u1', xcd.taskId)
  const xcs = await waitTerminal(xc, 'u1', xcd.taskId)
  check('codex 任务可取消', xcc.status === 'cancelled' && xcs === 'cancelled', JSON.stringify({ cc: xcc.status, cs: xcs }))

  // 8. 自动验收 + 验收通过自动合并 + 完成通知
  const mkRepo = (name) => {
    const dir = path.join(tmp, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n')
    execFileSync('git', ['-C', dir, 'init', '-q'])
    execFileSync('git', ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@local', 'add', '-A'])
    execFileSync('git', ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', 'init'])
    return dir
  }
  const repoAuto = mkRepo('repo-auto')
  const delivered = []
  const sessions = new SessionStore(dataDir)
  let flushed = 0
  const autoService = new SubagentService({
    config: { subagent: { executor: 'api', baseUrl, model: 'fake-gpt', apiKeyEnv: 'SUBAGENT_TEST_KEY', timeoutMs: 30000, autoReview: true, autoMerge: true, notify: true, profiles: { review: { role: 'reviewer', executor: 'api' } } } },
    dataDir,
    env,
    logger: { error() {} },
    deliveryStore: { enqueue: (userId, item) => delivered.push({ userId, item }) },
    sessionStore: sessions,
    flush: () => { flushed++ },
  })
  const ad = await autoService.dispatch('u3', { goal: '自动验收测试', workdir: repoAuto, acceptance: ['README 包含 updated by subagent'], waitSeconds: 15 })
  check('自动验收通过（review.auto）', ad.status === 'completed' && ad.review?.verdict === 'pass' && ad.review?.auto === true, JSON.stringify(ad))
  check('验收通过自动合并回主仓库', ad.merge?.merged === true && fs.readFileSync(path.join(repoAuto, 'README.md'), 'utf8').includes('updated by subagent'), JSON.stringify(ad.merge))

  // 8.1 合并前自动对齐落后的分支、同仓库合并互斥、冲突自动返工
  const mergeService = new SubagentService({ config: { subagent: { autoMerge: true } }, dataDir, env, logger: { error() {} } })
  const makeMergeBranch = (name, files = {}) => {
    const dir = mkRepo(name)
    execFileSync('git', ['-C', dir, 'branch', '-M', 'main'])
    const wt = path.join(tmp, `${name}-wt`)
    const branch = `subagent/${name}`
    execFileSync('git', ['-C', dir, 'worktree', 'add', '-q', '-b', branch, wt, 'main'])
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(wt, file), content)
    execFileSync('git', ['-C', wt, 'add', '-A'])
    execFileSync('git', ['-C', wt, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', `change ${name}`])
    return { dir, wt, branch, task: { taskId: `sub_merge_${name}`, userId: 'u-merge', status: 'completed', attempts: 1, maxAttempts: 2, profile: 'default', brief: { goal: `merge ${name}` }, workspace: { repo: dir, worktree: wt, branch, targetBranch: 'main' } } }
  }
  const lagging = makeMergeBranch('merge-lagging', { 'feature.txt': 'feature\n' })
  fs.writeFileSync(path.join(lagging.dir, 'main.txt'), 'main advanced\n')
  execFileSync('git', ['-C', lagging.dir, 'add', '-A'])
  execFileSync('git', ['-C', lagging.dir, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', 'advance main'])
  const lagResult = await mergeService._autoMerge('u-merge', lagging.task)
  check('分支落后 main 时合并前自动 rebase 对齐', lagResult.merge?.merged === true && lagResult.merge?.aligned === true && fs.existsSync(path.join(lagging.dir, 'main.txt')), JSON.stringify(lagResult.merge))

  const concurrentRepo = mkRepo('merge-concurrent')
  execFileSync('git', ['-C', concurrentRepo, 'branch', '-M', 'main'])
  const makeConcurrentBranch = (name, file, content) => {
    const wt = path.join(tmp, `${name}-wt`)
    const branch = `subagent/${name}`
    execFileSync('git', ['-C', concurrentRepo, 'worktree', 'add', '-q', '-b', branch, wt, 'main'])
    fs.writeFileSync(path.join(wt, file), content)
    execFileSync('git', ['-C', wt, 'add', '-A'])
    execFileSync('git', ['-C', wt, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', `change ${name}`])
    return { taskId: `sub_merge_${name}`, userId: 'u-merge', status: 'completed', attempts: 1, maxAttempts: 2, profile: 'default', brief: { goal: `merge ${name}` }, workspace: { repo: concurrentRepo, worktree: wt, branch, targetBranch: 'main' } }
  }
  const concurrentA = { task: makeConcurrentBranch('merge-concurrent-a', 'a.txt', 'a\n') }
  const concurrentB = { task: makeConcurrentBranch('merge-concurrent-b', 'b.txt', 'b\n') }
  const [concurrentResultA, concurrentResultB] = await Promise.all([
    mergeService._autoMerge('u-merge', concurrentA.task),
    mergeService._autoMerge('u-merge', concurrentB.task),
  ])
  check('同一仓库并发合并由仓库级锁串行化', concurrentResultA.merge?.merged === true && concurrentResultB.merge?.merged === true && fs.existsSync(path.join(concurrentRepo, 'a.txt')) && fs.existsSync(path.join(concurrentRepo, 'b.txt')), JSON.stringify({ a: concurrentResultA.merge, b: concurrentResultB.merge }))

  const conflict = makeMergeBranch('merge-conflict', { 'README.md': '# subagent\n' })
  fs.writeFileSync(path.join(conflict.dir, 'README.md'), '# main\n')
  execFileSync('git', ['-C', conflict.dir, 'add', '-A'])
  execFileSync('git', ['-C', conflict.dir, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', 'conflicting main'])
  const conflictService = new SubagentService({ config: { subagent: { autoMerge: true } }, dataDir, env, logger: { error() {} } })
  conflictService._pump = () => {}
  const conflictResult = await conflictService._autoMerge('u-merge-conflict', conflict.task)
  check('合并冲突自动打回子代理并携带冲突信息返工', conflictResult.status === 'queued' && conflictResult.merge?.conflict === true && conflictResult.brief?.reviewNotes?.some((note) => /README\.md|冲突/.test(note)), JSON.stringify(conflictResult))

  const autoHistory = sessions.history('u3', sessions.getCurrentId('u3'), { limit: 0 })
  check('完成后写猫娘口吻通知并 flush', delivered.length === 1 && /主人/.test(delivered[0].item.content) && flushed >= 1, JSON.stringify(delivered))
  check('完成通知追加到会话时间线且不泄露任务书', autoHistory.length === 1 && autoHistory[0].role === 'assistant' && /主人/.test(autoHistory[0].text) && !autoHistory[0].text.includes('自动验收测试'), JSON.stringify(autoHistory))
  const autoReviewCall = calls.findLast((call) => call.messages.some((m) => m.role === 'system' && String(m.content).includes('审核代理')))
  const autoReviewInput = autoReviewCall?.messages.filter((m) => m.role === 'user').map((m) => String(m.content)).join('\n') || ''
  check('独立审核代理收到任务书、worktree、base commit、diff 和程序化测试结果', autoReviewInput.includes('完整 diff（按文件分块') && autoReviewInput.includes('本次 commit：') && autoReviewInput.includes('程序化测试（真实退出码与输出）') && autoReviewInput.includes('工作区路径：') && autoReviewInput.includes('base commit：'), autoReviewInput.slice(0, 500))
  const reviewerDispatch = autoService.status('u3', ad.taskId).log.find((e) => e.type === 'reviewer_dispatched')
  const reviewerCalls = calls.filter((call) => call.messages.some((m) => m.role === 'system' && String(m.content).includes('审核代理')))
  check('独立审核代理使用 reviewer profile 且自身不递归验收', reviewerDispatch?.profile === 'review' && reviewerDispatch?.role === 'reviewer' && reviewerCalls.length === 1)

  const repoChecks = mkRepo('repo-programmatic-review')
  fs.writeFileSync(path.join(repoChecks, 'widget.mjs'), 'export const ready = true\n')
  fs.mkdirSync(path.join(repoChecks, 'scripts'))
  fs.writeFileSync(path.join(repoChecks, 'scripts', 'smoke-widget.mjs'), "console.log('widget smoke passed')\n")
  execFileSync('git', ['-C', repoChecks, 'add', '-A'])
  execFileSync('git', ['-C', repoChecks, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', 'add widget with smoke'])
  const checkBase = execFileSync('git', ['-C', repoChecks, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  fs.writeFileSync(path.join(repoChecks, 'widget.mjs'), 'export const ready = true\n// changed\n')
  execFileSync('git', ['-C', repoChecks, 'add', '-A'])
  execFileSync('git', ['-C', repoChecks, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', 'verify widget'])
  const programService = mkService('fake-gpt')
  const programTask = { workspace: { worktree: repoChecks, baseCommit: checkBase }, result: { changedFiles: ['widget.mjs'] }, brief: {} }
  const programPass = await programService._programmaticReview(programTask)
  check('程序化验收运行改动 mjs 检查及匹配 smoke 并通过', programPass.ok && programPass.output.includes('node --check') && programPass.output.includes('smoke-widget.mjs') && programPass.output.includes('widget smoke passed') && programPass.commits.includes('verify widget'), JSON.stringify(programPass))
  fs.writeFileSync(path.join(repoChecks, 'widget.mjs'), 'export const ready = {\n')
  execFileSync('git', ['-C', repoChecks, 'add', '-A'])
  execFileSync('git', ['-C', repoChecks, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', 'break widget syntax'])
  const programFail = await programService._programmaticReview(programTask)
  check('程序化验收以 node --check 真实失败退出码拒绝', !programFail.ok && /node --check widget\.mjs exit=/.test(programFail.summary) && programFail.output.includes('SyntaxError'), JSON.stringify(programFail))
  const explicitTask = { ...programTask, brief: { testCommand: 'node scripts/smoke-widget.mjs' } }
  const explicitResult = await programService._programmaticReview(explicitTask)
  check('brief 可明确指定 smoke 测试命令', explicitResult.output.includes('node scripts/smoke-widget.mjs') && explicitResult.output.includes('widget smoke passed'), JSON.stringify(explicitResult))

  const repoJsonTolerance = mkRepo('repo-json-tolerance')
  const jsonService = new SubagentService({
    config: { subagent: { executor: 'api', baseUrl, model: 'fake-gpt', apiKeyEnv: 'SUBAGENT_TEST_KEY', timeoutMs: 30000, autoReview: true, autoMerge: false, notify: false, profiles: { review: { role: 'reviewer', executor: 'api' } } } },
    dataDir,
    env,
    logger: { error() {} },
  })
  const jsonTask = await jsonService.dispatch('u-json', { goal: '自动验收 JSON 容错测试', workdir: repoJsonTolerance, waitSeconds: 15 })
  check('独立 reviewer profile 输出 pass 并被采纳', jsonTask.status === 'completed' && jsonTask.review?.verdict === 'pass' && jsonTask.review?.auto === true, JSON.stringify({ review: jsonTask.review }))
  autoService._notify('u3', ad)
  check('同一终态通知不重复写入', delivered.length === 1 && sessions.history('u3', sessions.getCurrentId('u3'), { limit: 0 }).length === 1)
  const standaloneReviewer = await autoService.dispatch('u-review-role', { goal: '审核角色不递归测试', workdir: repoAuto, profile: 'review', waitSeconds: 10 })
  check('reviewer role 任务自身不触发验收或自动合并', standaloneReviewer.status === 'completed' && standaloneReviewer.role === 'reviewer' && !standaloneReviewer.autoReview && !standaloneReviewer.merge)

  const terminalSessions = new SessionStore(dataDir)
  const terminalDelivered = []
  const terminalService = new SubagentService({
    config: { subagent: { notify: true } },
    dataDir,
    deliveryStore: { enqueue: (userId, item) => terminalDelivered.push({ userId, item }) },
    sessionStore: terminalSessions,
  })
  for (const [index, status] of ['completed', 'failed', 'cancelled', 'quota_exhausted'].entries()) {
    const task = {
      taskId: `sub_terminal_${status}`,
      status,
      profile: 'default',
      brief: { goal: '不要把这段内部任务书推进聊天' },
      finishedAt: `2026-12-28T00:00:0${index}Z`,
      merge: status === 'completed' ? { merged: true } : null,
      error: status === 'failed' ? { message: '执行器超时，未能完成修改' } : null,
    }
    terminalService._save('u-terminal', task)
    terminalService._notify('u-terminal', task)
    terminalService._notify('u-terminal', task)
  }
  const mergeFailedTask = {
    taskId: 'sub_terminal_merge-failed',
    status: 'completed',
    profile: 'default',
    brief: { goal: '自动合并失败原因' },
    merge: { merged: false, error: '目标分支存在冲突，自动合并已回滚' },
  }
  const reviewFailedTask = {
    taskId: 'sub_terminal_review-failed',
    status: 'completed',
    profile: 'default',
    brief: { goal: '自动验收失败原因' },
    autoReview: { ok: false, error: '验收服务暂时不可用' },
  }
  for (const task of [mergeFailedTask, reviewFailedTask]) {
    terminalService._save('u-terminal', task)
    terminalService._notify('u-terminal', task)
    terminalService._notify('u-terminal', task)
  }
  const terminalHistory = terminalSessions.history('u-terminal', terminalSessions.getCurrentId('u-terminal'), { limit: 0 })
  const terminalFailedText = terminalHistory.find((m) => m.text.includes('执行器超时'))?.text || ''
  const terminalMergeFailedText = terminalHistory.find((m) => m.text.includes('目标分支存在冲突'))?.text || ''
  const terminalReviewFailedText = terminalHistory.find((m) => m.text.includes('验收服务暂时不可用'))?.text || ''
  const terminalFailedDelivery = terminalDelivered.find(({ item }) => item.meta?.taskId === 'sub_terminal_failed')?.item?.content || ''
  const terminalOutcomes = terminalDelivered.map(({ item }) => item.meta?.outcome).filter(Boolean)
  const completeOutcome = terminalOutcomes.length === 6 && terminalOutcomes.every((outcome) => (
    ['completed', 'failed', 'cancelled', 'quota_exhausted'].includes(outcome.status)
      && outcome.stage && outcome.reasonCode && outcome.detail && outcome.next
      && outcome.reason?.code === outcome.reasonCode && outcome.reason?.detail === outcome.detail
  ))
  check('终态都写入助手消息并保留结构化 delivery', terminalHistory.length === 6 && terminalDelivered.length === 6 && completeOutcome && terminalHistory.every((m) => m.role === 'assistant' && /主人/.test(m.text) && /阶段：.+原因：.+下一步：/.test(m.text) && !m.text.includes('内部任务书') && m.meta?.outcome?.stage), JSON.stringify({ terminalHistory, terminalDelivered }))
  check('终态策略覆盖 completed/failed/cancelled/quota 及验收/合并失败', (() => {
    const keys = new Set(terminalOutcomes.map((outcome) => outcome.key))
    return ['completed_merged', 'failed', 'cancelled', 'quota_exhausted', 'completed_merge_failed', 'completed_review_failed'].every((key) => keys.has(key))
  })(), JSON.stringify(terminalOutcomes))
  check('失败通知带具体原因且不是笼统文案', /执行器超时/.test(terminalFailedText) && terminalFailedText === terminalFailedDelivery && !terminalFailedText.includes('没做成，晚点一起看看喵'), JSON.stringify({ terminalFailedText, terminalFailedDelivery }))
  check('失败通知摘要优先使用 review.feedback 且截断约 100 字', (() => {
    const feedback = '验收反馈：' + '很长的具体问题。'.repeat(20)
    const task = { taskId: 'sub_terminal_feedback-priority', status: 'failed', profile: 'default', review: { feedback }, error: { message: '应该被优先级跳过' }, result: { summary: '也应该被优先级跳过' } }
    terminalService._save('u-terminal', task)
    terminalService._notify('u-terminal', task)
    const text = terminalSessions.history('u-terminal', terminalSessions.getCurrentId('u-terminal'), { limit: 0 }).find((m) => m.text.includes('验收反馈'))?.text || ''
    const outcome = terminalService.status('u-terminal', 'sub_terminal_feedback-priority').outcome
    return outcome?.stage === 'execution' && outcome.reason.detail.startsWith('验收反馈：') && outcome.reason.detail.length <= 101 && !outcome.reason.detail.includes('应该被优先级跳过')
  })())
  check('自动合并失败通知带错误摘要', /目标分支存在冲突/.test(terminalMergeFailedText), terminalMergeFailedText)
  check('自动验收失败通知带错误摘要', /验收服务暂时不可用/.test(terminalReviewFailedText), terminalReviewFailedText)

  // 9. 自动验收 reject → 自动返工 → 2 次后失败并通知
  const repoRej = mkRepo('repo-rej')
  const deliveredRej = []
  const rejService = new SubagentService({
    config: { subagent: { executor: 'api', baseUrl, model: 'fake-gpt', apiKeyEnv: 'SUBAGENT_TEST_KEY', timeoutMs: 30000, autoReview: true, autoMerge: false, notify: true, profiles: { review: { role: 'reviewer', executor: 'api' } } } },
    dataDir,
    env,
    logger: { error() {} },
    deliveryStore: { enqueue: (userId, item) => deliveredRej.push({ userId, item }) },
    flush: () => {},
  })
  const rd = await rejService.dispatch('u4', { goal: '自动验收不通过测试', workdir: repoRej, waitSeconds: 1 })
  const rFinal = await waitTerminal(rejService, 'u4', rd.taskId, 20000)
  const rTask = rejService.status('u4', rd.taskId)
  check('自动验收 reject 返工 2 次后失败', rFinal === 'failed' && rTask.attempts === 2 && rTask.error?.code === 'SUBAGENT_REVIEW_REJECTED', JSON.stringify({ rFinal, attempts: rTask.attempts, err: rTask.error }))
  const reworkPrompt = calls.some((call) => call.messages.some((m) => m.role === 'user' && String(m.content || '').includes('上次验收未通过，反馈：') && String(m.content || '').includes('README 里没看到要求的那行')))
  check('审核 reject feedback 传回产出代理返工任务书', reworkPrompt)
  check('失败通知带验收反馈且写猫娘口吻', deliveredRej.length === 1 && /主人/.test(deliveredRej[0].item.content) && /README 里没看到要求的那行/.test(deliveredRej[0].item.content) && !deliveredRej[0].item.content.includes('没做成，晚点一起看看喵'), JSON.stringify(deliveredRej))

  // 10. 自动验收失败重试一次 & 两次都失败记录 + 通知
  const repoRetry = mkRepo('repo-retry')
  const retryService = new SubagentService({
    config: { subagent: { executor: 'api', baseUrl, model: 'fake-gpt', apiKeyEnv: 'SUBAGENT_TEST_KEY', timeoutMs: 30000, autoReview: true, autoMerge: false, notify: false, profiles: { review: { role: 'reviewer', executor: 'api' } } } },
    dataDir,
    env,
    logger: { error() {} },
  })
  const rt = await retryService.dispatch('u5', { goal: '自动验收重试测试', workdir: repoRetry, waitSeconds: 15 })
  check('自动验收由 reviewer role 一次完成并记录 profile', rt.status === 'completed' && rt.review?.verdict === 'pass' && rt.autoReview?.ok === true && rt.autoReview?.attempts === 1 && rt.autoReview?.profile === 'review', JSON.stringify({ review: rt.review, autoReview: rt.autoReview }))

  const repoFail = mkRepo('repo-review-fail')
  const deliveredFail = []
  const failService = new SubagentService({
    config: { subagent: { executor: 'api', baseUrl, model: 'fake-gpt', apiKeyEnv: 'SUBAGENT_TEST_KEY', timeoutMs: 30000, autoReview: true, autoMerge: false, notify: true } },
    dataDir,
    env,
    logger: { error() {} },
    deliveryStore: { enqueue: (userId, item) => deliveredFail.push({ userId, item }) },
    flush: () => {},
  })
  const ft = await failService.dispatch('u6', { goal: '自动验收一直失败测试', workdir: repoFail, waitSeconds: 15 })
  check('未配置 reviewer profile 时使用内置 reviewer 职能代理（独立线程，不用单独配模型）', ft.status === 'completed' && ft.review?.verdict === 'pass' && ft.autoReview?.ok === true && ft.autoReview?.profile === 'reviewer', JSON.stringify({ review: ft.review, autoReview: ft.autoReview }))
  check('内置 reviewer 通过后通知走验收通过文案', deliveredFail.length === 1 && /验收/.test(deliveredFail[0].item.content) && deliveredFail[0].item.meta?.outcome?.stage === 'auto_review', JSON.stringify(deliveredFail))
  const failLog = failService.status('u6', ft.taskId).log || []
  check('内置 reviewer 审核日志记录 profile/role', failLog.some((e) => e.type === 'reviewer_dispatched' && e.profile === 'reviewer' && e.role === 'reviewer') && failService.resolveConfig('reviewer').role === 'reviewer' && failService.hasProfile('reviewer'))

  // 11. 常驻线程空闲 2 小时自动刷新
  const profFile2 = path.join(dataDir, 'users', 'u1', 'subagents', 'profiles', 'default.json')
  try {
    // 前面的失败/取消用例可能已清掉 profile 文件：直接写入过期的线程记录来触发空闲刷新
    fs.mkdirSync(path.dirname(profFile2), { recursive: true })
    let st = {}
    try { st = JSON.parse(fs.readFileSync(profFile2, 'utf8')) } catch {}
    st.threadId = 'fake-thread-1'
    st.updatedAt = new Date(Date.now() - 3 * 3600 * 1000).toISOString()
    fs.writeFileSync(profFile2, JSON.stringify(st))
  } catch {}
  const beforeArgs = fs.existsSync(codexArgsLog) ? fs.readFileSync(codexArgsLog, 'utf8').trim().split('\n').length : 0
  const xIdle = await xService.dispatch('u1', { goal: '空闲刷新后的新任务', workdir: repo, waitSeconds: 10 })
  const afterArgs = fs.readFileSync(codexArgsLog, 'utf8').trim().split('\n').slice(beforeArgs).map((l) => { try { return JSON.parse(l) } catch { return [] } })
  const idleLog = (xService.status('u1', xIdle.taskId).log || []).some((e) => e.type === 'codex_thread_idle_refresh')
  check('线程空闲超 2 小时自动刷新（新起线程不走 resume）', xIdle.status === 'completed' && idleLog && afterArgs.length > 0 && !afterArgs.some((a) => a.includes('resume')), JSON.stringify({ idleLog, afterArgs }))

  // 12. worktree 每日清理
  const cleanupService = new SubagentService({
    config: { scheduler: { timezone: 'Asia/Shanghai' }, subagent: { executor: 'api', baseUrl, model: 'fake-gpt', apiKeyEnv: 'SUBAGENT_TEST_KEY', timeoutMs: 30000, autoReview: false, autoMerge: false, notify: false, cleanupHour: 4 } },
    dataDir,
    env,
    logger: { error() {} },
  })
  const d1Worktree = d1.worktree
  const cResult = await cleanupService.cleanupWorktrees()
  const d1BranchStill = execFileSync('git', ['-C', repo, 'branch', '--list', `subagent/${d1.taskId}`], { encoding: 'utf8' })
  check('清理已结束任务的 worktree（目录删除、分支保留）', cResult.removed >= 1 && !fs.existsSync(d1Worktree) && d1BranchStill.includes(`subagent/${d1.taskId}`), JSON.stringify(cResult))
  check('清理后任务标记 worktreeCleanedAt', !!cleanupService._read('u1', d1.taskId)?.worktreeCleanedAt)

  const cleanupData = path.join(tmp, 'data-clean')
  const schedService = new SubagentService({
    config: { scheduler: { timezone: 'Asia/Shanghai' }, subagent: { cleanupHour: 4 } },
    dataDir: cleanupData,
    env,
    logger: { error() {} },
  })
  const before4 = await schedService._maybeDailyCleanup(new Date('2026-12-27T19:00:00Z'))
  const after4 = await schedService._maybeDailyCleanup(new Date('2026-12-27T21:00:00Z'))
  const again4 = await schedService._maybeDailyCleanup(new Date('2026-12-27T22:00:00Z'))
  check('每日清理在 4 点前跳过、4 点后执行、当天只跑一次', before4.skipped === true && before4.reason === 'not-yet' && !after4.skipped && again4.skipped === true && again4.reason === 'done-today', JSON.stringify({ before4, after4, again4 }))

  // 7. 路径越界 / 受保护文件 / 危险命令拦截
  const fakeTask = { workspace: { worktree: d1.worktree } }
  const envBlocked = await service._execTool(fakeTask, 'read_file', { path: '.env' })
  check('受保护文件禁止读取', /受保护/.test(envBlocked), envBlocked)
  let escaped = ''
  try {
    escaped = await service._execTool(fakeTask, 'read_file', { path: '../../etc/passwd' })
  } catch (err) {
    escaped = `THROW ${err?.message || err}`
  }
  check('路径越界被拒绝', /越界/.test(escaped), escaped)
  const badCmd = await service._execTool(fakeTask, 'run_command', { command: 'sudo rm -rf /' })
  check('危险命令被拒绝', /不允许/.test(badCmd), badCmd)

  // 8. 工具注册与权限（ownerOnly）+ 系统提示路由指引
  const registry = new ToolRegistry({
    devices: { list: () => [], call: async () => ({}) },
    memory: { add: () => ({}), list: () => [] },
    files: new FileStore(dataDir, { maxUploadMb: 50 }),
    config: { scheduler: { timezone: 'Asia/Shanghai' }, limits: { execTimeoutMs: 60000 }, _dataDir: dataDir },
    dataDir,
    subagent: service,
  })
  const ownerNames = registry.schemas({ userId: 'u1', role: 'owner' }).map((t) => t.name)
  const userNames = registry.schemas({ userId: 'u2', role: 'user' }).map((t) => t.name)
  check('owner 可见 subagent.* 工具', ['subagent.dispatch', 'subagent.status', 'subagent.review', 'subagent.cancel'].every((n) => ownerNames.includes(n)))
  check('普通用户不可见 subagent.*', !userNames.some((n) => n.startsWith('subagent.')))
  const execStatus = await registry.execute('subagent.status', { taskId: d1.taskId }, { userId: 'u1', role: 'owner', media: [] })
  const statusText = typeof execStatus.data === 'string' ? execStatus.data : JSON.stringify(execStatus.data)
  check('subagent.status 工具可执行', /"status": "completed"/.test(statusText) && statusText.includes(d1.taskId), statusText.slice(0, 200))
  const limitedStatus = await registry.execute('subagent.status', { limit: 1 }, { userId: 'u1', role: 'owner', media: [] })
  const limitedRows = JSON.parse(typeof limitedStatus.data === 'string' ? limitedStatus.data : JSON.stringify(limitedStatus.data))
  check('subagent.status limit 限制最近任务数量', Array.isArray(limitedRows) && limitedRows.length === 1, JSON.stringify(limitedRows))

  const promptText = buildSystemPrompt({
    root: ROOT,
    dataDir,
    userId: 'u1',
    toolHints: [{ name: 'subagent.dispatch', description: '派单' }],
  })
  check('系统提示包含子代理路由指引', /## 子代理/.test(promptText) && /主人的需求必须由你自己接管做完/.test(promptText))
  const codePrompt = buildSystemPrompt({
    root: ROOT,
    dataDir,
    userId: 'u1',
    toolHints: [{ name: 'pc.code_task', description: '派给 PC 代码代理' }],
  })
  const promptNone = buildSystemPrompt({ root: ROOT, dataDir, userId: 'u1', toolHints: [] })
  check('代码查询/读代码/查实现/排障派 query，修改派 change', /代码查询\/读代码、查实现、排障（包括查云端日志和会话数据）使用 kind=query；代码修改使用 kind=change/.test(codePrompt) && /必须先调 pc\.code_task/.test(codePrompt))
  check('主会话禁止自行用本机工具翻源码或日志，只有不可用或没额度时接管', /不要自行使用本机工具翻源码或日志；只有 PC 代码代理不可用或没额度时，才允许自己接管/.test(codePrompt))
  check('主会话保留日常聊天/日程/提醒禁调用规则', codePrompt.includes('日常聊天/日程/提醒不要调用'))
  check('无 pc.code_task 时不出现 PC 代码代理指引', !/## PC 代码代理/.test(promptNone))
  check('无 subagent 工具时不出现子代理指引', !/## 子代理/.test(promptNone))
} catch (err) {
  failed++
  console.error('❌ 冒烟异常：', err)
} finally {
  try { server.closeAllConnections?.() } catch {}
  try { await new Promise((resolve) => server.close(resolve)) } catch {}
  if (!process.env.KEEP_SMOKE_TMP) { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} } else { console.log('TMP:', tmp) }
}

console.log(`\n${failed ? '❌' : '✅'} 子代理冒烟：${passed} 通过，${failed} 失败`)
process.exit(failed ? 1 : 0)

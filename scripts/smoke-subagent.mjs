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
    calls.push({ model: json.model, messages: json.messages || [] })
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
    // 自动验收请求（同款 /chat/completions）：根据任务内容返回 pass / reject
    if (msgs.some((m) => m.role === 'system' && String(m.content || '').includes('代码验收助手'))) {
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

  // 1. 派单 → 工具循环改代码 → 完成
  const d1 = await service.dispatch('u1', {
    goal: '改 README 加一行说明',
    workdir: repo,
    acceptance: ['README.md 包含 updated by subagent'],
    waitSeconds: 10,
  })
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
  check('cancel 取消执行中任务并保持 cancelled', cc.status === 'cancelled' && cs.status === 'cancelled', JSON.stringify({ cd: cd.status, cc: cc.status, cs: cs.status }))

  // 6.5 Codex CLI 执行体（假 codex 脚本冒烟）
  const fakeCodex = path.join(tmp, 'fake-codex.cjs')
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
  fs.chmodSync(fakeCodex, 0o755)
  const mkCodex = (extraEnv = {}) => new SubagentService({
    config: { subagent: { executor: 'codex', codexBin: fakeCodex, timeoutMs: 30000, autoReview: false, autoMerge: false, notify: false } },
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

  // 常驻待命：同一个 profile 保留 codex 线程，后续任务走 resume 复用
  const profileFile = path.join(dataDir, 'users', 'u1', 'subagents', 'profiles', 'default.json')
  let threadSaved = ''
  try { threadSaved = JSON.parse(fs.readFileSync(profileFile, 'utf8')).threadId || '' } catch {}
  check('codex 常驻线程已记录', threadSaved === 'fake-thread-1', threadSaved)
  const xd2 = await xService.dispatch('u1', { goal: '第二个 codex 任务', workdir: repo, waitSeconds: 10 })
  const codexArgLines = fs.readFileSync(codexArgsLog, 'utf8').trim().split('\n').map((l) => { try { return JSON.parse(l) } catch { return [] } })
  check('第二个任务走 codex resume（--all 复用线程）', xd2.status === 'completed' && codexArgLines.some((a) => a.includes('resume') && a.includes('fake-thread-1') && a.includes('--all')), JSON.stringify(codexArgLines))

  // 多子代理扩展接口：profiles 档位 + 未知档位报错
  let unknownProfileErr = ''
  try { await xService.dispatch('u1', { goal: 'x', workdir: repo, profile: 'nope', waitSeconds: 0 }) } catch (err) { unknownProfileErr = String(err?.message || err) }
  check('未知子代理档位报错', /未知子代理档位/.test(unknownProfileErr), unknownProfileErr)
  const pService = new SubagentService({
    config: { subagent: { executor: 'api', baseUrl, model: 'fake-gpt', apiKeyEnv: 'SUBAGENT_TEST_KEY', timeoutMs: 30000, autoReview: false, autoMerge: false, notify: false, profiles: { alt: { executor: 'codex', codexBin: fakeCodex } } } },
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
  await new Promise((r) => setTimeout(r, 300))
  const xcs = xc.status('u1', xcd.taskId)
  check('codex 任务可取消', xcc.status === 'cancelled' && xcs.status === 'cancelled', JSON.stringify({ cc: xcc.status, cs: xcs.status }))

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
  let flushed = 0
  const autoService = new SubagentService({
    config: { subagent: { executor: 'api', baseUrl, model: 'fake-gpt', apiKeyEnv: 'SUBAGENT_TEST_KEY', timeoutMs: 30000, autoReview: true, autoMerge: true, notify: true } },
    dataDir,
    env,
    logger: { error() {} },
    deliveryStore: { enqueue: (userId, item) => delivered.push({ userId, item }) },
    flush: () => { flushed++ },
  })
  const ad = await autoService.dispatch('u3', { goal: '自动验收测试', workdir: repoAuto, acceptance: ['README 包含 updated by subagent'], waitSeconds: 15 })
  check('自动验收通过（review.auto）', ad.status === 'completed' && ad.review?.verdict === 'pass' && ad.review?.auto === true, JSON.stringify(ad))
  check('验收通过自动合并回主仓库', ad.merge?.merged === true && fs.readFileSync(path.join(repoAuto, 'README.md'), 'utf8').includes('updated by subagent'), JSON.stringify(ad.merge))
  check('完成后写通知并 flush', delivered.length === 1 && /子代理已完成并合并/.test(delivered[0].item.content) && flushed >= 1, JSON.stringify(delivered))

  // 9. 自动验收 reject → 自动返工 → 2 次后失败并通知
  const repoRej = mkRepo('repo-rej')
  const deliveredRej = []
  const rejService = new SubagentService({
    config: { subagent: { executor: 'api', baseUrl, model: 'fake-gpt', apiKeyEnv: 'SUBAGENT_TEST_KEY', timeoutMs: 30000, autoReview: true, autoMerge: false, notify: true } },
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
  check('失败也写通知', deliveredRej.length === 1 && /子代理任务失败/.test(deliveredRej[0].item.content), JSON.stringify(deliveredRej))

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

  const promptText = buildSystemPrompt({
    root: ROOT,
    dataDir,
    userId: 'u1',
    toolHints: [{ name: 'subagent.dispatch', description: '派单' }],
  })
  check('系统提示包含子代理路由指引', /## 子代理/.test(promptText) && /退化为自己做/.test(promptText))
  const promptNone = buildSystemPrompt({ root: ROOT, dataDir, userId: 'u1', toolHints: [] })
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

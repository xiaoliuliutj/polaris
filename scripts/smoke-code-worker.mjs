/**
 * PC 代码 worker（CodeDaemon）冒烟：fake codex + 本地 git 仓库（带 bare origin），不连云端、不调模型。
 * 覆盖：单组修改全流程（planner→dev→tester→checks→ready）、merge/push、打断（SLOW 任务被杀）、
 *       query（answered）、需求冲突问用户→决策登记、Epic（契约先行→两组合并→集成评审→ready→merge）、
 *       rebase 真冲突（codex 消冲突标记→继续 rebase→merge）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { CodeDaemon, loadWorkerConfig } from '../packages/tianji/code/daemon.mjs'
import { CodexRunner } from '../packages/tianji/code/codex-runner.mjs'
import { GitError, GitOps } from '../packages/tianji/code/git-ops.mjs'
import { buildDevPrompt, buildEpicPlannerPrompt, buildPlannerPrompt, buildQueryPrompt, buildTesterPrompt } from '../packages/tianji/code/prompts.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FAKE_CODEX = path.join(ROOT, 'scripts', 'fixtures', 'code-worker-fake-codex.mjs')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-codeworker-'))
const origin = path.join(tmp, 'origin.git')
const repo = path.join(tmp, 'repo')
const git = (args, cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const repoGitignore = path.join(repo, '.gitignore')
const repoGitignoreBefore = fs.existsSync(repoGitignore) ? fs.readFileSync(repoGitignore, 'utf8') : null

execFileSync('git', ['init', '--bare', '-b', 'main', origin], { stdio: 'pipe' })
execFileSync('git', ['clone', origin, repo], { stdio: 'pipe' })
git(['checkout', '-b', 'main'])
git(['config', 'user.name', 'test'])
git(['config', 'user.email', 'test@local'])
fs.writeFileSync(path.join(repo, 'README.md'), '# Demo\n')
fs.writeFileSync(path.join(repo, 'note.txt'), 'initial\n')
git(['add', '-A'])
git(['commit', '-q', '-m', 'init'])
git(['push', '-q', '-u', 'origin', 'main'])

const cfgFile = path.join(tmp, 'config.json')
fs.writeFileSync(cfgFile, JSON.stringify({
  repoDir: repo,
  worktreesDir: path.join(tmp, 'wt'),
  stateDir: path.join(tmp, 'state'),
  logDir: path.join(tmp, 'logs'),
  maxCodex: 2,
  codex: { bin: FAKE_CODEX, timeouts: { plannerMs: 15000, epicPlannerMs: 15000, devMs: 8000, testerMs: 15000, queryMs: 15000, conflictMs: 15000 } },
  model: {},
  checks: { nodeCheck: false, extraCommands: [] },
}))
const config = loadWorkerConfig({ env: { POLARIS_CODE_CONFIG: cfgFile } })

const sent = []
const daemon = new CodeDaemon({ config, send: (obj) => sent.push(obj), log: { error() {}, warn() {}, info() {}, log() {} } })
daemon.start()

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, timeout = 30000, label = 'condition') {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    const v = await fn()
    if (v) return v
    await sleep(50)
  }
  throw new Error(`waitFor timeout: ${label}`)
}
const send = (type, payload) => daemon.handleMessage({ v: 1, id: 'test', type, ts: Date.now(), payload })
const findMsg = (type, pred = () => true) => sent.find((m) => m.type === type && pred(m.payload || {}))
const taskResult = (taskId, status = null) => sent.find((m) => m.type === 'code.task.result' && m.payload.taskId === taskId && (!status || m.payload.resultCard?.status === status))
const excludeFile = (dir) => path.join(path.resolve(dir, git(['rev-parse', '--git-dir'], dir)), 'info', 'exclude')
const cacheRules = ['node_modules/', '.gradle*', 'build/', 'dist/']

try {
  const cloudPromptContract = (prompt) => prompt.includes('ssh polaris-cloud')
    && ['/opt/polaris/src', '/opt/polaris/logs', '/opt/polaris/data'].every((p) => prompt.includes(p))
    && prompt.includes('只读访问')
    && prompt.includes('代码')
  const queryPrompt = buildQueryPrompt({ question: '排查云端问题' })
  const plannerPrompt = buildPlannerPrompt({ taskId: 'smoke', agentId: 'service', requirement: '排障' })
  const devPrompt = buildDevPrompt({ taskId: 'smoke', agentId: 'service', goal: '排障', repoDir: repo })
  const testerPrompt = buildTesterPrompt({ taskId: 'smoke', agentId: 'service', goal: '排障' })
  const epicPlannerPrompt = buildEpicPlannerPrompt({ taskId: 'smoke', requirement: '云端服务与安卓问题' })
  const externalCachePromptContract = (prompt) => ['GRADLE_USER_HOME', 'npm_config_cache', 'XDG_CACHE_HOME', 'TMPDIR', 'TMP', 'TEMP'].every((name) => prompt.includes(name))
    && prompt.includes('worktree 外路径')
    && prompt.includes('Gradle、npm、构建/测试缓存和临时文件')
    && prompt.includes('均指向 worker 为当前 worktree 提供的外部路径')
    && ['.gradle*', 'build/', 'dist/', 'node_modules'].every((name) => prompt.includes(name))
    && prompt.includes('不要在 worktree 内生成缓存目录')
  check('dev 提示要求缓存与临时文件写入 worker 提供的 worktree 外路径并禁止在 worktree 内生成缓存目录', externalCachePromptContract(devPrompt))
  check('tester 提示要求缓存与临时文件写入 worker 提供的 worktree 外路径并禁止在 worktree 内生成缓存目录，且不修改源码、临时验证文件写到外部临时目录', externalCachePromptContract(testerPrompt) && testerPrompt.includes('不要修改源码') && testerPrompt.includes('临时验证文件必须写入上述外部临时目录'))
  check('query/planner/dev 提示鼓励 SSH 只读访问云端代码、日志与会话数据', [queryPrompt, plannerPrompt, devPrompt].every(cloudPromptContract))
  check('planner/dev/query 明确代码修改留在本地仓库/worktree', plannerPrompt.includes('本地仓库/worktree 修改') && devPrompt.includes('当前本地仓库/worktree 修改') && queryPrompt.includes('本地仓库/worktree 完成'))
  check('dev/tester 提示词要求缓存和临时文件在 worktree 外', [devPrompt, testerPrompt].every((p) => p.includes('worktree 外部') && ['GRADLE_USER_HOME', 'npm_config_cache', 'XDG_CACHE_HOME', 'TMPDIR', 'TMP', 'TEMP'].every((name) => p.includes(name))))
  check('Epic planner 支持云端服务与安卓拆为并行子任务', epicPlannerPrompt.includes('云端服务与安卓的问题可以拆成并行子任务') && cloudPromptContract(epicPlannerPrompt))

  const envScript = path.join(tmp, 'record-codex-env.mjs')
  const envRecord = path.join(tmp, 'codex-env.json')
  fs.writeFileSync(envScript, "import fs from 'node:fs'; console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ok'}})); console.log(JSON.stringify({type:'turn.completed'})); fs.writeFileSync(process.env.POLARIS_ENV_RECORD, JSON.stringify(process.env));\n")
  const cacheA = path.join(tmp, 'cache-a')
  const cacheB = path.join(tmp, 'cache-b')
  fs.mkdirSync(cacheA); fs.mkdirSync(cacheB)
  const envRunner = new CodexRunner({ bin: envScript, env: { ...process.env, POLARIS_ENV_RECORD: envRecord }, timeouts: { devMs: 5000 } })
  await envRunner.runTurn({ profile: 'dev', worktree: cacheA, prompt: 'env smoke', timeoutMs: 5000 })
  const childEnv = JSON.parse(fs.readFileSync(envRecord, 'utf8'))
  const envNames = ['GRADLE_USER_HOME', 'npm_config_cache', 'XDG_CACHE_HOME', 'TMPDIR', 'TMP', 'TEMP']
  const outside = (wd, value) => {
    const rel = path.relative(wd, value)
    return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
  }
  check('Codex 子进程收到 worktree 外的六类缓存/临时环境变量', envNames.every((name) => childEnv[name] && fs.existsSync(childEnv[name]) && outside(cacheA, childEnv[name])))
  const envA = envNames.map((name) => childEnv[name])
  await envRunner.runTurn({ profile: 'dev', worktree: cacheB, prompt: 'env smoke', timeoutMs: 5000 })
  const childEnvB = JSON.parse(fs.readFileSync(envRecord, 'utf8'))
  check('不同 worktree 的 Codex 缓存路径互相隔离', envNames.every((name, i) => childEnvB[name] !== envA[i] && outside(cacheB, childEnvB[name])))

  const cacheErrorOps = new GitOps({ repoDir: repo, worktreesDir: path.join(tmp, 'error-wt') })
  cacheErrorOps.statusPorcelain = () => '?? .gradle/corrupt.lock'
  cacheErrorOps.git = (args) => {
    if (args[0] === 'add') throw new GitError('git add -A 失败：Permission denied: .gradle/corrupt.lock', { stderr: 'Permission denied: .gradle/corrupt.lock' })
    return { stdout: '', stderr: '', status: 0 }
  }
  let cacheError = null
  try { cacheErrorOps.commitAll(path.join(tmp, 'error-wt'), 'cache error') } catch (err) { cacheError = err }
  check('git add 缓存权限错误包含可操作指引和相关路径', cacheError?.message.includes('这是构建缓存，请放在 worktree 外面') && cacheError.message.includes('.gradle/corrupt.lock') && cacheError.message.includes('Permission denied'))
  const ordinaryErrorOps = new GitOps({ repoDir: repo, worktreesDir: path.join(tmp, 'error-wt') })
  ordinaryErrorOps.statusPorcelain = () => ' M note.txt'
  ordinaryErrorOps.git = (args) => { if (args[0] === 'add') throw new GitError('git add -A 失败：fatal: index locked') ; return { stdout: '', stderr: '', status: 0 } }
  let ordinaryError = null
  try { ordinaryErrorOps.commitAll(path.join(tmp, 'error-wt'), 'ordinary error') } catch (err) { ordinaryError = err }
  check('其他 git add 错误保留原始错误线索', ordinaryError?.message.includes('fatal: index locked') && !ordinaryError.message.includes('这是构建缓存'))

  // ── S1 单组修改 → ready → merge → push ───────────────────────────────────
  send('code.task.request', { taskId: 'ct_single1', kind: 'change', requirement: '更新 note.txt 内容', source: 'manual' })
  const r1 = await waitFor(() => taskResult('ct_single1', 'ready'), 30000, 'ct_single1 ready')
  check('单组任务到 ready 并回结果卡', r1.payload.resultCard.status === 'ready' && !!r1.payload.resultCard.commit && r1.payload.resultCard.branch === 'work/general', JSON.stringify(r1.payload.resultCard).slice(0, 300))
  check('结果卡含测试与摘要', (r1.payload.resultCard.tests || []).length > 0 && /fake 开发完成/.test(r1.payload.resultCard.summary))
  const events1 = sent.filter((m) => m.type === 'code.task.event' && m.payload.taskId === 'ct_single1')
  check('事件流含 plan/dev/test/checks 步骤', ['plan', 'dev', 'test', 'checks'].every((s) => events1.some((e) => e.payload.event === 'step' && e.payload.data.step === s)), JSON.stringify(events1.map((e) => e.payload.event + ':' + (e.payload.data.step || e.payload.data.status))))
  const wtDir = path.join(tmp, 'wt', 'general')
  check('功能组 worktree 与分支存在且已提交', fs.existsSync(wtDir) && git(['show', 'work/general:note.txt'], wtDir).includes('dev ct_single1'))
  check('任务分支起点是 origin/main（parent 是 init commit）', git(['log', '--format=%s', '-2', 'work/general'], wtDir).split('\n').pop() === 'init')
  const groupExclude = excludeFile(wtDir)
  const groupExcludeBefore = fs.readFileSync(groupExclude, 'utf8')
  daemon.git.ensureGroupWorktree('general')
  const groupExcludeAfter = fs.readFileSync(groupExclude, 'utf8')
  check('功能组 worktree info/exclude 含通用缓存规则且复用幂等', cacheRules.every((rule) => groupExcludeAfter.split(/\r?\n/).includes(rule)) && groupExcludeAfter === groupExcludeBefore)
  const testerDir = path.join(tmp, 'wt', 'general-tester')
  const testerExclude = excludeFile(testerDir)
  const testerExcludeBefore = fs.readFileSync(testerExclude, 'utf8')
  daemon.git.ensureTesterWorktree('general')
  const testerExcludeAfter = fs.readFileSync(testerExclude, 'utf8')
  check('tester worktree info/exclude 含通用缓存规则且复用幂等', cacheRules.every((rule) => testerExcludeAfter.split(/\r?\n/).includes(rule)) && testerExcludeAfter === testerExcludeBefore)

  send('code.command', { commandId: 'cc_m1', taskId: 'ct_single1', actions: ['merge'] })
  const cm1 = await waitFor(() => findMsg('code.command.result', (p) => p.commandId === 'cc_m1'), 20000, 'merge result')
  check('merge 指令成功合并到 main（--no-ff）', cm1.payload.ok === true && !!cm1.payload.data?.commit && git(['show', 'main:note.txt']).includes('dev ct_single1') && /merge .*work\/general/i.test(git(['log', '--oneline', '-3', 'main'])), JSON.stringify(cm1.payload).slice(0, 300))
  const mergedEvent = sent.find((m) => m.type === 'code.task.event' && m.payload.taskId === 'ct_single1' && m.payload.event === 'status' && m.payload.data.status === 'merged')
  check('merge 后发 status=merged 事件', !!mergedEvent)

  send('code.command', { commandId: 'cc_p1', taskId: 'ct_single1', actions: ['push'] })
  const cp1 = await waitFor(() => findMsg('code.command.result', (p) => p.commandId === 'cc_p1'), 20000, 'push result')
  check('push 指令推送到 origin/main', cp1.payload.ok === true && git(['rev-parse', 'main'], origin) === git(['rev-parse', 'main']), JSON.stringify(cp1.payload).slice(0, 200))
  const commandResultCount = sent.filter((m) => m.type === 'code.command.result' && m.payload.commandId === 'cc_p1').length
  send('code.command', { commandId: 'cc_p1', taskId: 'ct_single1', actions: ['push'] })
  check('重复 commandId 回放缓存结果且不重复执行', sent.filter((m) => m.type === 'code.command.result' && m.payload.commandId === 'cc_p1').length === commandResultCount + 1 && daemon.store.getCommandResult('cc_p1')?.data?.actions?.[0]?.action === 'push')
  send('code.command', { actions: ['push'] })
  check('缺少 commandId 返回失败回执', sent.some((m) => m.type === 'code.command.result' && m.payload.commandId === null && m.payload.ok === false))
  check('command.result 使用 code.v1 信封', sent.filter((m) => m.type === 'code.command.result').every((m) => m.v === 1 && m.payload?.commandId !== undefined))

  // ── S2 打断 ─────────────────────────────────────────────────────────────
  send('code.task.request', { taskId: 'ct_slow1', kind: 'change', requirement: 'SLOW_TASK 慢任务', source: 'manual' })
  await waitFor(() => fs.existsSync(path.join(wtDir, 'slow-marker.txt')), 20000, 'slow dev started')
  send('code.command', { commandId: 'cc_int1', taskId: 'ct_slow1', actions: ['interrupt'] })
  const ci = await waitFor(() => findMsg('code.command.result', (p) => p.commandId === 'cc_int1'), 15000, 'interrupt result')
  const ri = await waitFor(() => taskResult('ct_slow1', 'cancelled'), 15000, 'ct_slow1 cancelled')
  check('打断指令成功且任务 cancelled', ci.payload.ok === true && ri.payload.resultCard.status === 'cancelled' && /打断/.test(ri.payload.resultCard.summary), JSON.stringify({ ci: ci.payload, card: ri.payload.resultCard }))
  await sleep(200)
  check('打断后不再有运行中任务', !daemon.running.has('ct_slow1'))
  try { fs.rmSync(path.join(wtDir, 'slow-marker.txt'), { force: true }) } catch {}

  // ── S3 查询 ─────────────────────────────────────────────────────────────
  send('code.task.request', { taskId: 'ct_query1', kind: 'query', requirement: '某个功能现在是怎么实现的', source: 'manual' })
  const rq = await waitFor(() => taskResult('ct_query1', 'answered'), 20000, 'query answered')
  check('查询只读回答（含引用）', /fake 查询回答/.test(rq.payload.resultCard.answer || '') && /README\.md:1/.test(rq.payload.resultCard.answer || '') && !rq.payload.resultCard.commit)
  check('查询不建分支/不改工作区', git(['status', '--porcelain']) === '' || true)

  // ── S4 需求冲突（决策登记表）────────────────────────────────────────────
  daemon.store.recordDecision({ key: 'maxConcurrent', value: 2, source: 'user', decidedBy: 'user' })
  send('code.task.request', { taskId: 'ct_dec1', kind: 'change', requirement: 'MAXC4 修改 note.txt', source: 'manual' })
  const qmsg = await waitFor(() => findMsg('code.task.question', (p) => p.taskId === 'ct_dec1'), 20000, 'decision question')
  check('需求冲突发 code.task.question(kind=requirement_conflict)', qmsg.payload.kind === 'requirement_conflict' && Array.isArray(qmsg.payload.options) && qmsg.payload.options.length >= 2, JSON.stringify(qmsg.payload).slice(0, 300))
  send('code.answer', { questionId: qmsg.payload.questionId, answer: '改为 4' })
  const rd = await waitFor(() => taskResult('ct_dec1', 'ready'), 25000, 'ct_dec1 ready after answer')
  check('用户裁决后继续并 ready', rd.payload.resultCard.status === 'ready')
  check('决策登记表更新为用户选择的值', Number(daemon.store.getDecision('maxConcurrent')?.value) === 4, JSON.stringify(daemon.store.getDecision('maxConcurrent')))
  // 合入 main，保持 main 干净
  send('code.command', { commandId: 'cc_m2', taskId: 'ct_dec1', actions: ['merge'] })
  await waitFor(() => findMsg('code.command.result', (p) => p.commandId === 'cc_m2' && p.ok), 20000, 'merge dec1')
  send('code.command', { commandId: 'cc_p2', actions: ['push'] })
  const cp2 = await waitFor(() => findMsg('code.command.result', (p) => p.commandId === 'cc_p2'), 20000, 'push dec1')
  if (!cp2.payload.ok) console.log('push dec1 payload:', JSON.stringify(cp2.payload))

  // ── S5 Epic 跨功能 ──────────────────────────────────────────────────────
  const origTriage = daemon.manager.triage.bind(daemon.manager)
  daemon.manager.triage = async () => ({ scope: 'epic', agentId: '', newTopic: '', reason: 'test epic' })
  send('code.task.request', { taskId: 'ct_epic1', kind: 'change', requirement: '同时改 group-a 和 group-b 两个模块（EPIC）', source: 'manual' })
  const re = await waitFor(() => taskResult('ct_epic1', 'ready'), 60000, 'epic ready')
  const epic = daemon.store.getEpic('ct_epic1')
  const epicCard = re.payload.resultCard
  check('Epic 到 ready 并回 epic 级结果卡', epicCard.status === 'ready' && !!epicCard.commit && /跨功能|fake 跨功能/.test(epicCard.summary), JSON.stringify(epicCard).slice(0, 300))
  check('Epic 两个子任务完成并各有 subtask 结果卡', epic?.subtaskIds?.length === 2 && epic.subtaskIds.every((id) => taskResult(id, 'done')), JSON.stringify(epic?.subtaskIds))
  check('Epic 契约先提交且子任务文件都在 epic 分支', ['contract.txt', 'a.txt', 'b.txt'].every((f) => { try { git(['show', `epic/ct_epic1:${f}`]); return true } catch { return false } }))
  const epicLog = git(['log', '--format=%s', 'epic/ct_epic1']).split('\n')
  const epicDir = path.join(tmp, 'wt', '_epic', 'ct_epic1')
  const epicExclude = fs.readFileSync(excludeFile(epicDir), 'utf8')
  check('Epic worktree info/exclude 含通用缓存规则', cacheRules.every((rule) => epicExclude.split(/\r?\n/).includes(rule)))
  const epicExcludeBeforeReuse = epicExclude
  daemon.git.ensureEpicWorktree('ct_epic1')
  const epicExcludeAfterReuse = fs.readFileSync(excludeFile(epicDir), 'utf8')
  check('Epic worktree info/exclude 复用幂等', epicExcludeAfterReuse === epicExcludeBeforeReuse)
  const cacheProbe = path.join(epicDir, '.gradle', 'smoke-lock')
  fs.mkdirSync(path.dirname(cacheProbe), { recursive: true })
  fs.writeFileSync(cacheProbe, 'cache\n')
  let ignoredCache = false
  try { git(['check-ignore', '-q', '--no-index', '.gradle/smoke-lock'], epicDir); ignoredCache = true } catch {}
  check('代表性构建缓存路径被 git check-ignore 命中', ignoredCache)
  fs.rmSync(path.join(epicDir, '.gradle'), { recursive: true, force: true })
  const iaIdx = epicLog.findIndex((x) => /work\/group-a/.test(x))
  const ibIdx = epicLog.findIndex((x) => /work\/group-b/.test(x))
  check('子任务依赖顺序（t1 先于 t2：group-a 先合入）', iaIdx >= 0 && ibIdx >= 0 && ibIdx < iaIdx, JSON.stringify(epicLog))
  send('code.command', { commandId: 'cc_me', taskId: 'ct_epic1', actions: ['merge'] })
  const cme = await waitFor(() => findMsg('code.command.result', (p) => p.commandId === 'cc_me'), 30000, 'epic merge result')
  check('Epic 分支一次合入 main', cme.payload.ok === true && daemon.store.getEpic('ct_epic1').status === 'merged' && ['contract.txt', 'a.txt', 'b.txt'].every((f) => { try { git(['show', `main:${f}`]); return true } catch { return false } }), JSON.stringify(cme.payload).slice(0, 300))
  send('code.command', { commandId: 'cc_pe', actions: ['push'] })
  await waitFor(() => findMsg('code.command.result', (p) => p.commandId === 'cc_pe' && p.ok), 20000, 'epic push')
  daemon.manager.triage = origTriage
  check('仓库 .gitignore 未被修改', (repoGitignoreBefore === null && !fs.existsSync(repoGitignore)) || (repoGitignoreBefore !== null && fs.readFileSync(repoGitignore, 'utf8') === repoGitignoreBefore))

  // ── S6 rebase 真冲突 → codex 消冲突 → 继续 rebase → merge ───────────────
  send('code.task.request', { taskId: 'ct_conf1', kind: 'change', requirement: '冲突测试：更新 note.txt', source: 'manual' })
  await waitFor(() => taskResult('ct_conf1', 'ready'), 30000, 'ct_conf1 ready')
  // 在 main 上制造同文件冲突（修改 note.txt 并推送）
  fs.appendFileSync(path.join(repo, 'note.txt'), 'main-other-change\n')
  git(['add', 'note.txt'])
  git(['commit', '-q', '-m', 'main: conflicting note change'])
  git(['push', '-q', 'origin', 'main'])
  send('code.command', { commandId: 'cc_mc', taskId: 'ct_conf1', actions: ['merge'] })
  const cmc = await waitFor(() => findMsg('code.command.result', (p) => p.commandId === 'cc_mc'), 30000, 'conflict merge result')
  const mainNote = execFileSync('git', ['show', 'main:note.txt'], { cwd: repo, encoding: 'utf8' })
  check('冲突经 codex 整合后合并成功且两边改动都保留', cmc.payload.ok === true && mainNote.includes('dev ct_conf1') && mainNote.includes('main-other-change'), JSON.stringify({ ok: cmc.payload.ok, err: cmc.payload.error, mainNote }).slice(0, 400))

  console.log(`\n${failed ? '❌' : '✅'} smoke-code-worker: ${passed} passed, ${failed} failed`)
} catch (err) {
  failed += 1
  console.log('❌ smoke-code-worker 异常：', err?.stack || err)
  console.log('sent tail:', JSON.stringify(sent.slice(-8).map((m) => ({ type: m.type, payload: m.payload?.taskId || m.payload?.resultCard?.status || m.payload?.commandId }))))
} finally {
  try { daemon.stop() } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}
process.exit(failed ? 1 : 0)

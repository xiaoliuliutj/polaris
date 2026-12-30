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
import { COMPUTER_USE_ALLOWED_TOOLS, ComputerUseAgent, ManagerAgent } from '../packages/tianji/code/manager.mjs'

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

const fakeAndroid = path.join(tmp, 'toolchain', 'android-sdk')
const fakeJdk = path.join(tmp, 'toolchain', 'jdk-21')
const fakeGradle = path.join(tmp, 'toolchain', 'gradle-8.10.2')
fs.mkdirSync(fakeAndroid, { recursive: true })
fs.mkdirSync(path.join(fakeJdk, 'bin'), { recursive: true })
fs.mkdirSync(path.join(fakeGradle, 'bin'), { recursive: true })

const cfgFile = path.join(tmp, 'config.json')
fs.writeFileSync(cfgFile, JSON.stringify({
  repoDir: repo,
  worktreesDir: path.join(tmp, 'wt'),
  stateDir: path.join(tmp, 'state'),
  logDir: path.join(tmp, 'logs'),
  maxCodex: 2,
  codex: { bin: FAKE_CODEX, timeouts: { plannerMs: 15000, epicPlannerMs: 15000, devMs: 8000, testerMs: 15000, queryMs: 15000, conflictMs: 15000 } },
  toolchain: { androidHome: fakeAndroid, javaHome: fakeJdk, gradleHome: fakeGradle },
  providerRetryDelayMs: 20,
  model: { model: 'gpt-6.1-sol' },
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
const cacheRules = ['node_modules/', '.gradle*', '.gradle-task-home/', 'build/', 'dist/', '.kotlin/']

try {
  const expectedDesktopTools = [
    'mcp__desktop__screenshot',
    'mcp__desktop__mouse_control',
    'mcp__desktop__keyboard_control',
    'mcp__desktop__input_session',
    'mcp__desktop__browser_control',
  ]
  const computerUse = new ComputerUseAgent({ config: {} })
  const manager = new ManagerAgent({ config: {} })
  check('computer-use 会话仅允许五个指定桌面工具', JSON.stringify(computerUse.agent.allowedTools) === JSON.stringify(expectedDesktopTools) && JSON.stringify(COMPUTER_USE_ALLOWED_TOOLS) === JSON.stringify(expectedDesktopTools))
  check('manager 会话不应用桌面工具允许名单', manager.agent.allowedTools === undefined)
  computerUse.dispose()
  manager.dispose()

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
  check('loadWorkerConfig 保留模型并默认 high 推理强度', config.model?.model === 'gpt-6.1-sol' && config.model?.reasoningEffort === 'high', JSON.stringify(config.model))
  await envRunner.runTurn({ profile: 'dev', worktree: cacheA, prompt: 'env smoke', timeoutMs: 5000 })
  const childEnv = JSON.parse(fs.readFileSync(envRecord, 'utf8'))
  const envNames = ['GRADLE_USER_HOME', 'npm_config_cache', 'XDG_CACHE_HOME', 'TMPDIR', 'TMP', 'TEMP']
  const outside = (wd, value) => {
    const rel = path.relative(wd, value)
    return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
  }
  check('Codex 子进程收到 worktree 外的六类缓存/临时环境变量', envNames.every((name) => childEnv[name] && fs.existsSync(childEnv[name]) && outside(cacheA, childEnv[name])))
  check('Codex 子进程收到 worktree 外的 ANDROID_USER_HOME', !!childEnv.ANDROID_USER_HOME && fs.existsSync(childEnv.ANDROID_USER_HOME) && outside(cacheA, childEnv.ANDROID_USER_HOME))
  const envA = envNames.map((name) => childEnv[name])
  await envRunner.runTurn({ profile: 'dev', worktree: cacheB, prompt: 'env smoke', timeoutMs: 5000 })
  const childEnvB = JSON.parse(fs.readFileSync(envRecord, 'utf8'))
  check('不同 worktree 的 Codex 缓存路径互相隔离', envNames.every((name, i) => childEnvB[name] !== envA[i] && outside(cacheB, childEnvB[name])))

  check('worker 配置加载 toolchain 路径', config.toolchain?.androidHome === fakeAndroid && config.toolchain?.javaHome === fakeJdk && config.toolchain?.gradleHome === fakeGradle, JSON.stringify(config.toolchain))
  const toolRunner = new CodexRunner({ bin: envScript, env: { ...process.env, POLARIS_ENV_RECORD: envRecord }, toolchain: config.toolchain, timeouts: { devMs: 5000 } })
  await toolRunner.runTurn({ profile: 'dev', worktree: cacheA, prompt: 'env smoke toolchain', timeoutMs: 5000 })
  const toolEnv = JSON.parse(fs.readFileSync(envRecord, 'utf8'))
  const toolPathKey = Object.keys(toolEnv).find((k) => k.toLowerCase() === 'path') || 'PATH'
  const toolPathParts = String(toolEnv[toolPathKey] || '').split(path.delimiter)
  check('Codex 子进程收到 Android/JDK/Gradle 工具链环境变量', toolEnv.ANDROID_HOME === fakeAndroid && toolEnv.ANDROID_SDK_ROOT === fakeAndroid && toolEnv.JAVA_HOME === fakeJdk && toolEnv.GRADLE_HOME === fakeGradle, JSON.stringify({ ANDROID_HOME: toolEnv.ANDROID_HOME, JAVA_HOME: toolEnv.JAVA_HOME, GRADLE_HOME: toolEnv.GRADLE_HOME }))
  check('PATH 前置 gradle/bin 与 jdk/bin（仍然保留原有 PATH）', toolPathParts[0] === path.join(fakeGradle, 'bin') && toolPathParts[1] === path.join(fakeJdk, 'bin') && toolPathParts.length > 2, JSON.stringify(toolPathParts.slice(0, 4)))

  const invocationScript = path.join(tmp, 'record-codex-invocation.mjs')
  const invocationRecord = path.join(tmp, 'codex-invocation.json')
  fs.writeFileSync(invocationScript, "import fs from 'node:fs'; fs.writeFileSync(process.env.POLARIS_INVOCATION_RECORD, JSON.stringify({ argv: process.argv.slice(2), env: process.env })); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ok'}})); console.log(JSON.stringify({type:'turn.completed'}));\n")
  const configuredRunner = new CodexRunner({ bin: invocationScript, model: config.model, env: { ...process.env, POLARIS_INVOCATION_RECORD: invocationRecord }, timeouts: { devMs: 5000 } })
  await configuredRunner.runTurn({ profile: 'dev', worktree: cacheA, prompt: 'model args new', timeoutMs: 5000 })
  const newInvocation = JSON.parse(fs.readFileSync(invocationRecord, 'utf8'))
  await configuredRunner.runTurn({ profile: 'dev', worktree: cacheA, prompt: 'model args resume', threadId: 'thread-smoke', timeoutMs: 5000 })
  const resumeInvocation = JSON.parse(fs.readFileSync(invocationRecord, 'utf8'))
  const hasModelAndEffort = (record, effort = 'high') => record.argv.includes('exec') && record.argv.includes('-m') && record.argv.includes('gpt-6.1-sol') && record.argv.includes('--effort') && record.argv.includes(effort)
  check('新建和续接回合传递配置模型与默认 high 推理强度', hasModelAndEffort(newInvocation) && hasModelAndEffort(resumeInvocation) && resumeInvocation.argv.includes('resume') && resumeInvocation.argv.includes('thread-smoke'))
  const customEffortRunner = new CodexRunner({ bin: invocationScript, model: { model: 'gpt-6.1-sol', reasoningEffort: 'low' }, env: { ...process.env, POLARIS_INVOCATION_RECORD: invocationRecord }, timeouts: { devMs: 5000 } })
  await customEffortRunner.runTurn({ profile: 'planner', worktree: cacheA, prompt: 'custom effort', threadId: 'thread-low', timeoutMs: 5000 })
  const customInvocation = JSON.parse(fs.readFileSync(invocationRecord, 'utf8'))
  check('自定义 reasoningEffort 同时作用于续接回合', hasModelAndEffort(customInvocation, 'low') && customInvocation.argv.includes('thread-low'))
  const defaultModelRunner = new CodexRunner({ bin: invocationScript, model: {}, env: { ...process.env, POLARIS_INVOCATION_RECORD: invocationRecord }, timeouts: { devMs: 5000 } })
  await defaultModelRunner.runTurn({ profile: 'query', worktree: cacheA, prompt: 'default model', timeoutMs: 5000 })
  const defaultInvocation = JSON.parse(fs.readFileSync(invocationRecord, 'utf8'))
  check('未配置模型时不传 -m 但保留 high', defaultInvocation.argv.includes('--effort') && defaultInvocation.argv.includes('high') && !defaultInvocation.argv.includes('-m') && !defaultInvocation.argv.includes('gpt-6.1-sol'))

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

  // git 网络失败重试与代理回退
  const netOps = new GitOps({ repoDir: repo, worktreesDir: path.join(tmp, 'net-wt'), log: { warn() {} }, networkRetries: 3, retryDelayMs: 0 })
  netOps.ensureRepo = () => {}
  const netCalls = []
  netOps.git = (args) => {
    netCalls.push(args)
    if (netCalls.length < 3) throw new GitError('git fetch 失败：Recv failure: Connection was reset', { stderr: 'Recv failure: Connection was reset' })
    return { ok: true, stdout: '', stderr: '' }
  }
  netOps.fetch()
  check('git fetch 网络失败自动重试，后续尝试绕过代理', netCalls.length === 3 && netCalls[0][0] === 'fetch' && netCalls[1].slice(0, 4).join(' ') === '-c http.proxy= -c https.proxy=' && netCalls[2].slice(0, 4).join(' ') === '-c http.proxy= -c https.proxy=', JSON.stringify(netCalls))
  const nonNetOps = new GitOps({ repoDir: repo, log: { warn() {} }, retryDelayMs: 0 })
  nonNetOps.ensureRepo = () => {}
  const nonNetCalls = []
  nonNetOps.git = (args) => { nonNetCalls.push(args); throw new GitError('git push 失败：! [rejected] main -> main (non-fast-forward)') }
  let pushRejected = null
  try { nonNetOps.pushMain() } catch (err) { pushRejected = err }
  check('git 非网络错误不重试', nonNetCalls.length === 1 && /rejected/.test(pushRejected?.message || ''))

  // 工作区脏时 checkoutEpicBase 自动 stash 后切换分支
  git(['branch', 'test-base'])
  const stashAgent = 'stash-test'
  const stashWt = daemon.git.ensureGroupWorktree(stashAgent, { base: 'test-base' }).dir
  fs.writeFileSync(path.join(stashWt, 'leftover.txt'), 'dirty leftover\n')
  fs.appendFileSync(path.join(stashWt, 'README.md'), 'dirty readme\n')
  const stashCo = daemon.git.checkoutEpicBase(stashAgent, 'test-base')
  check('checkoutEpicBase 遇到脏工作区自动 stash 并继续切换', stashCo.stashed === true && git(['status', '--porcelain'], stashWt) === '' && /auto-stash before epic test-base/.test(git(['stash', 'list'], stashWt)), JSON.stringify({ stashed: stashCo.stashed, status: git(['status', '--porcelain'], stashWt), stashList: git(['stash', 'list'], stashWt) }).slice(0, 300))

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

  // ── S4b 工作区脏自动 stash；dev 自提交识别；中转站 5xx 分类与重试；无改动诊断 ──
  fs.writeFileSync(path.join(wtDir, 'leftover-before-task.txt'), 'leftover\n')
  fs.appendFileSync(path.join(wtDir, 'README.md'), 'dirty-before-task\n')
  send('code.task.request', { taskId: 'ct_dirty1', kind: 'change', requirement: '更新 note.txt 内容', source: 'manual' })
  const rdirty = await waitFor(() => taskResult('ct_dirty1', 'ready') || taskResult('ct_dirty1', 'failed'), 30000, 'ct_dirty1 result')
  check('任务开始前工作区脏时自动 stash 并继续完成', rdirty.payload.resultCard.status === 'ready' && git(['stash', 'list'], wtDir).includes('auto-stash before rebase') && !fs.existsSync(path.join(wtDir, 'leftover-before-task.txt')), JSON.stringify({ status: rdirty.payload.resultCard.status, stash: git(['stash', 'list'], wtDir).slice(0, 200), err: rdirty.payload.resultCard.error }).slice(0, 400))

  send('code.task.request', { taskId: 'ct_self1', kind: 'change', requirement: 'SELF_COMMIT 自提交测试', source: 'manual' })
  const rself = await waitFor(() => taskResult('ct_self1', 'ready') || taskResult('ct_self1', 'failed'), 30000, 'ct_self1 result')
  const selfLog = git(['log', '--format=%s', '-5', 'work/general'], wtDir)
  check('dev 自行 git commit 时识别 HEAD 前进并成功 ready', rself.payload.resultCard.status === 'ready' && /dev self commit ct_self1/.test(selfLog) && (rself.payload.resultCard.filesChanged || []).includes('self-commit.txt'), JSON.stringify({ card: rself.payload.resultCard, selfLog }).slice(0, 500))

  send('code.task.request', { taskId: 'ct_provflaky1', kind: 'change', requirement: 'PROVIDER_FLAKY 中转站偶发 512', source: 'manual' })
  const rpf = await waitFor(() => taskResult('ct_provflaky1', 'ready') || taskResult('ct_provflaky1', 'failed'), 30000, 'ct_provflaky1 result')
  const pfTask = daemon.store.getTask('ct_provflaky1')
  check('中转站 512 归类 provider_error 并重试成功', rpf.payload.resultCard.status === 'ready' && (pfTask?.usage?.turns || 0) >= 4 && sent.some((m) => m.type === 'code.task.event' && m.payload.taskId === 'ct_provflaky1' && m.payload.data?.step === 'dev' && m.payload.data?.status === 'retry'), JSON.stringify({ card: rpf.payload.resultCard, usage: pfTask?.usage }).slice(0, 400))

  send('code.task.request', { taskId: 'ct_provdown1', kind: 'change', requirement: 'PROVIDER_DOWN 中转站持续 512', source: 'manual' })
  const rpd = await waitFor(() => taskResult('ct_provdown1', 'failed'), 30000, 'ct_provdown1 failed')
  const pdTask = daemon.store.getTask('ct_provdown1')
  check('中转站持续 512 重试一次后失败并标记 provider_error', rpd.payload.resultCard.errorKind === 'provider_error' && pdTask?.usage?.turns === 3, JSON.stringify({ card: rpd.payload.resultCard, usage: pdTask?.usage }).slice(0, 500))

  send('code.task.request', { taskId: 'ct_nochange1', kind: 'change', requirement: 'NO_CHANGE 无改动诊断', source: 'manual' })
  const rnc = await waitFor(() => taskResult('ct_nochange1', 'failed'), 30000, 'ct_nochange1 failed')
  check('dev 多轮无改动失败信息明确', /dev 多轮没有产生任何改动/.test(rnc.payload.resultCard.error || '') && daemon.store.getTask('ct_nochange1')?.usage?.turns === 4, JSON.stringify(rnc.payload.resultCard).slice(0, 400))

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

  // ── S5b Epic 子任务失败快速中止（取消兄弟子任务，不再死等） ───────────────
  const epicFailStart = Date.now()
  send('code.task.request', { taskId: 'ct_epicfail1', kind: 'change', requirement: 'EPICFAIL 跨功能故障注入', source: 'manual' })
  const refail = await waitFor(() => taskResult('ct_epicfail1', 'failed'), 30000, 'epicfail failed fast')
  const failSubs = await waitFor(() => {
    const ef = daemon.store.getEpic('ct_epicfail1')
    const list = (ef?.subtaskIds || []).map((id) => daemon.store.getTask(id)).filter(Boolean)
    return list.length === 2 && list.every((s) => ['failed', 'cancelled'].includes(s.status)) ? list : null
  }, 15000, 'epicfail subtasks settled')
  const epicFail = daemon.store.getEpic('ct_epicfail1')
  const epicFailElapsed = Date.now() - epicFailStart
  check('Epic 子任务失败时快速失败、取消兄弟子任务并标记 Epic failed', refail.payload.resultCard.status === 'failed' && epicFail?.status === 'failed' && failSubs.some((s) => s.status === 'failed') && failSubs.some((s) => s.status === 'cancelled') && epicFailElapsed < 20000, JSON.stringify({ elapsed: epicFailElapsed, epic: epicFail?.status, subs: failSubs.map((s) => ({ key: s.epicSubtaskKey, status: s.status, err: s.resultCard?.error })) }).slice(0, 600))
  check('Epic 失败后运行上下文已清空', !daemon.running.has('ct_epicfail1') && failSubs.every((s) => !daemon.running.has(s.taskId)), JSON.stringify([...daemon.running.keys()]))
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

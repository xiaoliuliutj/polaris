/**
 * 自更新冒烟：源码读写边界 / 审批标记 / 延时到回合结束 / local·git·rollback 部署 / 重启后结果归档 / git check
 * 用假的 supervisor 控制口（HTTP）和假的 build-release，不真的重启服务。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { SelfUpdateManager, resolveSelfUpdatePaths } from '../service/core/self-update.mjs'
import { ToolRegistry } from '../service/core/tools.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-selfupdate-smoke-'))
const root = path.join(tmp, 'proj')
const dataDir = path.join(root, 'data')
const requests = []

function writeFile(rel, content) {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content)
}

writeFile('service/index.mjs', 'export const version = 1\n')
writeFile('service/demo.mjs', 'export const demo = 1\n')
writeFile('service/auth.mjs', 'export const auth = 1\n')
writeFile('service/core/approvals.mjs', 'export const approvals = 1\n')
writeFile('service/core/self-update.mjs', 'export const selfUpdate = 1\n')
writeFile('docs/note.md', '# note\n')
writeFile('supervisor.mjs', '// immutable core\n')
writeFile('polaris.mjs', '// immutable cli\n')
writeFile('core/release.mjs', 'export const core = 1\n')
writeFile('polaris.config.json', '{"server":{"port":1}}\n')
writeFile('.env', 'SECRET=should-never-be-read\n')
writeFile('config/credentials.json', '{"token":"secret"}\n')
writeFile('package.json', '{"name":"fake"}\n')
writeFile('data/state.json', JSON.stringify({ current: 'releases/1', previous: 'releases/0' }))
// 核心自带构建脚本（self.update local 只走 core/build-release.mjs --source <工作区> <输出目录>）
writeFile('core/build-release.mjs', `
import fs from 'node:fs'
import path from 'node:path'
const argv = process.argv.slice(2)
const sourceIdx = argv.findIndex((a) => a === '--source')
const source = sourceIdx >= 0 ? argv[sourceIdx + 1] : ''
const rest = argv.filter((_, i) => i !== sourceIdx && i !== sourceIdx + 1)
const out = rest[rest.length - 1]
if (!source || !fs.existsSync(path.join(source, 'service', 'index.mjs'))) process.exit(2)
fs.mkdirSync(path.join(out, 'service'), { recursive: true })
fs.writeFileSync(path.join(out, 'service', 'index.mjs'), 'export const built = true\\n')
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ component: 'service', version: 'test' }))
`)

const control = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    let json = {}
    try { json = body ? JSON.parse(body) : {} } catch {}
    requests.push({ method: req.method, url: req.url, body: json })
    const send = (obj) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (req.method === 'GET' && req.url === '/status') {
      return send({ ok: true, supervisorPid: 4321, health: { ok: true }, serviceControl: { connected: true } })
    }
    if (req.method === 'POST' && req.url === '/deploy') {
      const valid = fs.existsSync(path.join(json.dir || '', 'service', 'index.mjs'))
      return send(valid ? { ok: true, current: 'releases/mock-deploy', health: { ok: true } } : { ok: false, error: '缺少 service/index.mjs' })
    }
    if (req.method === 'POST' && req.url === '/deployFromGit') {
      return send({ ok: true, current: 'releases/mock-git', ref: json.ref || 'stable', commit: 'abc1234' })
    }
    if (req.method === 'POST' && req.url === '/rollback') {
      return send({ ok: true, current: 'releases/0', health: { ok: true } })
    }
    send({ ok: false, error: 'not_found' })
  })
})
await new Promise((resolve) => control.listen(0, '127.0.0.1', resolve))
const controlPort = control.address().port

const listeners = new Map()
const fakeConv = {
  active: 0,
  activeCount() { return this.active },
  onRunFinished(runId, cb) {
    if (!listeners.has(runId)) listeners.set(runId, [])
    listeners.get(runId).push(cb)
    return true
  },
  finish(runId) {
    this.active = 0
    const list = listeners.get(runId) || []
    listeners.set(runId, [])
    for (const cb of list) cb({ ok: true })
  },
}

const manager = new SelfUpdateManager({
  root,
  coreDir: path.join(root, 'core'),
  config: { server: { controlPort } },
  dataDir,
  getConversation: () => fakeConv,
  afterRunDelayMs: 30,
})

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}
async function expectError(fn, part = '') {
  try { await fn(); return false } catch (err) { return !part || String(err.message || err).includes(part) }
}
async function waitFor(fn, ms = 4000, interval = 50) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, interval))
  }
  return false
}

try {
  /* 0. 两层路径解析：核心目录 vs 可写源码工作区 */
  const cloudBase = path.join(tmp, 'cloudbase')
  const cloudRel = path.join(cloudBase, 'releases', '2026-01-01T00-00-00')
  fs.mkdirSync(path.join(cloudBase, 'core'), { recursive: true })
  fs.writeFileSync(path.join(cloudBase, 'core', 'build-release.mjs'), '// core\n')
  fs.mkdirSync(cloudRel, { recursive: true })
  const p1 = resolveSelfUpdatePaths({ releaseRoot: cloudRel, config: { _root: cloudBase }, env: {} })
  check('resolve：云端布局 workspace=<base>/src、core=<base>/core', p1.workspace === path.join(cloudBase, 'src') && p1.coreDir === path.join(cloudBase, 'core'), JSON.stringify(p1))
  const pEnv = resolveSelfUpdatePaths({ releaseRoot: cloudRel, config: { _root: cloudBase }, env: { POLARIS_SOURCE_DIR: path.join(tmp, 'mysrc') } })
  check('resolve：POLARIS_SOURCE_DIR 覆盖工作区', pEnv.workspace === path.join(tmp, 'mysrc'))
  const pCfg = resolveSelfUpdatePaths({ releaseRoot: cloudRel, config: { _root: cloudBase, selfUpdate: { workspace: 'work' } }, env: {} })
  check('resolve：config.selfUpdate.workspace 覆盖默认', pCfg.workspace === path.join(cloudBase, 'work'))
  const devBase = path.join(tmp, 'devbase')
  fs.mkdirSync(path.join(devBase, 'core'), { recursive: true })
  fs.mkdirSync(path.join(devBase, '.git'))
  fs.writeFileSync(path.join(devBase, 'core', 'build-release.mjs'), '// core\n')
  const p2 = resolveSelfUpdatePaths({ releaseRoot: devBase, config: { _root: devBase }, env: {} })
  check('resolve：仓库根直接运行时 workspace=仓库根、core=core/', p2.workspace === devBase && p2.coreDir === path.join(devBase, 'core'), JSON.stringify(p2))

  /* 1. status */
  const st = await manager.status()
  check('status 读取 release 与 supervisor 健康', st.release === 'releases/1' && st.previous === 'releases/0' && st.healthy === true, JSON.stringify(st))

  /* 2. 读边界 */
  const readOk = manager.read({ path: 'service/demo.mjs' })
  check('self.read 可读业务源码并返回 sha256', readOk.content.includes('demo = 1') && readOk.sha256?.length === 64)
  check('self.read 可读不可变核心（只读）', manager.read({ path: 'supervisor.mjs' }).content.includes('immutable'))
  check('self.read 拒绝 .env', await expectError(() => manager.read({ path: '.env' }), '受限'))
  check('self.read 拒绝 polaris.config.json', await expectError(() => manager.read({ path: 'polaris.config.json' }), '受限'))
  check('self.read 拒绝 data/state.json', await expectError(() => manager.read({ path: 'data/state.json' }), '受限'))
  check('self.read 拒绝 config/credentials.json', await expectError(() => manager.read({ path: 'config/credentials.json' }), '受限'))
  check('self.read 拒绝跳出项目目录', await expectError(() => manager.read({ path: '../outside.txt' })))
  const listing = manager.list({ path: '.' })
  const envEntry = listing.entries.find((e) => e.name === '.env')
  check('self.list 标记受限条目', envEntry?.protected === true && listing.entries.some((e) => e.name === 'service' && !e.protected))

  /* 3. 写边界与乐观锁 */
  check('self.write 拒绝 supervisor.mjs', await expectError(() => manager.write({ path: 'supervisor.mjs', content: 'x' }), '不可变核心'))
  check('self.write 拒绝 polaris.mjs', await expectError(() => manager.write({ path: 'polaris.mjs', content: 'x' }), '不可变核心'))
  check('self.write 拒绝 core/ 核心文件', await expectError(() => manager.write({ path: 'core/build-release.mjs', content: 'x' }), '不可变核心'))
  check('self.write 拒绝 polaris.config.json', await expectError(() => manager.write({ path: 'polaris.config.json', content: '{}' }), '受限'))
  check('self.write 拒绝 scripts/build-release.mjs', await expectError(() => manager.write({ path: 'scripts/build-release.mjs', content: 'x' }), '不可变核心'))
  check('self.write 拒绝 package.json', await expectError(() => manager.write({ path: 'package.json', content: '{}' }), '不可变核心'))
  check('self.write 拒绝安全层 service/auth.mjs', await expectError(() => manager.write({ path: 'service/auth.mjs', content: 'x' }), '安全层'))
  check('self.write 拒绝安全层 service/core/approvals.mjs', await expectError(() => manager.write({ path: 'service/core/approvals.mjs', content: 'x' }), '安全层'))
  check('self.write 拒绝安全层 service/core/self-update.mjs', await expectError(() => manager.write({ path: 'service/core/self-update.mjs', content: 'x' }), '安全层'))
  check('self.read 可读安全层（只读）', manager.read({ path: 'service/auth.mjs' }).content.includes('auth = 1'))
  check('self.write 拒绝 ../ 穿越', await expectError(() => manager.write({ path: '../evil.mjs', content: 'x' })))
  check('self.write expectedHash 不一致拒绝', await expectError(() => manager.write({ path: 'service/demo.mjs', content: 'export const demo = 2\n', expectedHash: 'deadbeef' }), 'expectedHash'))
  const w1 = manager.write({ path: 'service/demo.mjs', content: 'export const demo = 2\n', expectedHash: readOk.sha256, by: 'u1' })
  check('self.write 正确 hash 可写', w1.ok && fs.readFileSync(path.join(root, 'service/demo.mjs'), 'utf8').includes('demo = 2'))
  const w2 = manager.write({ path: 'docs/new.md', content: '# new\n' })
  check('self.write 可新建 docs 下文件', w2.ok && fs.existsSync(path.join(root, 'docs/new.md')))

  /* 4. 工具注册表、owner 校验与审批标记 */
  const registry = new ToolRegistry({ devices: { list: () => [], call: async () => ({}) }, memory: {}, files: null, config: { limits: {} }, selfUpdate: manager })
  const names = registry.schemas().map((t) => t.name)
  check('注册 self.* 工具', ['self.status', 'self.check', 'self.list', 'self.read', 'self.write', 'self.update'].every((n) => names.includes(n)), names.join(','))
  check('self.write / self.update 内置强制审批', registry.requiresApproval('self.write') === true && registry.requiresApproval('self.update') === true)
  check('只读 self.* 不要求审批', registry.requiresApproval('self.read') === false && registry.requiresApproval('self.status') === false)
  const execRead = await registry.execute('self.read', { path: 'service/demo.mjs' }, { userId: 'u1', role: 'owner', runId: 'r0' })
  check('registry.execute(self.read) owner 正常', execRead.ok === true && execRead.data.content.includes('demo = 2'))
  check('非 owner 调用 self.read 被拒', await expectError(() => registry.execute('self.read', { path: 'service/demo.mjs' }, { userId: 'u2', role: 'user' }), '仅 owner'))
  check('无 role 上下文调用 self.write 被拒', await expectError(() => registry.execute('self.write', { path: 'docs/x.md', content: 'x' }, { userId: 'u1' }), '仅 owner'))

  const st2 = await manager.status()
  check('status 暴露 workspace/coreDir 两层路径', st2.workspace === root && st2.coreDir === path.join(root, 'core') && st2.workspaceExists === true, JSON.stringify({ w: st2.workspace, c: st2.coreDir }))
  const listSecurity = manager.list({ path: 'service' })
  check('self.list 标记安全层为 readonly', listSecurity.entries.find((e) => e.name === 'auth.mjs')?.readonly === true)

  /* 5. 对话回合中调用 → 延后到回合结束再部署 */
  fakeConv.active = 1
  const before = requests.length
  const scheduled = await manager.requestUpdate({ action: 'deploy', mode: 'local', runId: 'run1', by: 'u1' })
  check('回合中 self.update 返回 scheduled', scheduled.scheduled === true)
  check('回合未结束前不调用 supervisor', requests.length === before)
  fakeConv.finish('run1')
  const deployed = await waitFor(() => requests.some((r) => r.url === '/deploy'))
  check('回合结束后触发 /deploy 且 release 目录有效', deployed && requests.find((r) => r.url === '/deploy').body.dir.length > 0)
  await waitFor(() => {
    try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'self-update.json'), 'utf8')).last?.ok === true } catch { return false }
  })
  const metaAfterLocal = JSON.parse(fs.readFileSync(path.join(dataDir, 'self-update.json'), 'utf8'))
  check('部署后记录 last（无重启模拟路径）', metaAfterLocal.last?.ok === true && metaAfterLocal.last?.action === 'deploy' && metaAfterLocal.last?.mode === 'local', JSON.stringify(metaAfterLocal))

  /* 6. 无回合上下文：立即执行 rollback / git deploy */
  const rb = await manager.requestUpdate({ action: 'rollback', by: 'u1' })
  check('rollback 立即调用 /rollback', rb.ok === true && requests.some((r) => r.url === '/rollback') && rb.current === 'releases/0')
  const gitRes = await manager.requestUpdate({ action: 'deploy', mode: 'git', ref: 'main', by: 'u1' })
  const gitReq = requests.filter((r) => r.url === '/deployFromGit').pop()
  check('git 模式调用 /deployFromGit 并透传 ref', gitRes.ok === true && gitReq?.body?.ref === 'main')

  /* 7. 重启后结果归档（reconcileOnBoot） */
  const t0 = new Date(Date.now() - 1000).toISOString()
  fs.writeFileSync(path.join(dataDir, 'self-update.json'), JSON.stringify({
    version: 1,
    pending: { at: t0, action: 'deploy', mode: 'local', by: 'u1', from: 'releases/1' },
    last: null,
  }))
  fs.appendFileSync(path.join(dataDir, 'events.jsonl'), [
    JSON.stringify({ ts: new Date().toISOString(), type: 'deploy_begin', from: 'releases/1', to: 'releases/2' }),
    JSON.stringify({ ts: new Date().toISOString(), type: 'deploy_ok', release: 'releases/2' }),
  ].join('\n') + '\n')
  const reconciled = manager.reconcileOnBoot()
  check('reconcile：deploy_ok → last.ok=true', reconciled.last?.ok === true && reconciled.last?.release === 'releases/2' && reconciled.pending === null, JSON.stringify(reconciled.last))
  const t1 = new Date(Date.now() - 1000).toISOString()
  fs.writeFileSync(path.join(dataDir, 'self-update.json'), JSON.stringify({
    version: 1,
    pending: { at: t1, action: 'deploy', mode: 'local', by: 'u1', from: 'releases/2' },
    last: null,
  }))
  fs.appendFileSync(path.join(dataDir, 'events.jsonl'), JSON.stringify({ ts: new Date().toISOString(), type: 'deploy_rollback', restored: 'releases/2' }) + '\n')
  const reconciled2 = manager.reconcileOnBoot()
  check('reconcile：deploy_rollback → last.ok=false 且注明已回滚', reconciled2.last?.ok === false && String(reconciled2.last?.error).includes('回滚'), JSON.stringify(reconciled2.last))

  /* 8. git 状态与远端检查（真实临时 git 仓库） */
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  writeFile('.gitignore', '.env\nconfig/\ndata/\nreleases/\nlogs/\ndist/\nnode_modules/\n')
  writeFile('scripts/build-release.mjs', '// 项目里旧脚本路径的构建文件（工作区里也不该被 self.update 执行）\nexport {}\n')
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.email', 'smoke@example.com'])
  git(root, ['config', 'user.name', 'smoke'])
  git(root, ['add', '-A'])
  git(root, ['commit', '-m', 'init'])
  const bare = path.join(tmp, 'remote.git')
  execFileSync('git', ['init', '--bare', bare], { encoding: 'utf8' })
  git(root, ['remote', 'add', 'origin', bare])
  git(root, ['push', '-u', 'origin', 'main'])
  const gi = manager.gitInfo()
  check('gitInfo 返回分支/提交', gi.branch === 'main' && gi.commit?.length >= 7 && gi.dirtyCount === 0, JSON.stringify(gi))
  const chk = manager.check()
  check('self.check 已同步 → upToDate', chk.upToDate === true && chk.ref === 'main' && chk.local === chk.remote, JSON.stringify(chk))
  const gitDefault = await manager.requestUpdate({ action: 'deploy', mode: 'git', by: 'u1' })
  const gitDefaultReq = requests.filter((r) => r.url === '/deployFromGit').pop()
  check('git 模式不传 ref → 默认当前分支 main', gitDefault.ok === true && gitDefaultReq?.body?.ref === 'main', JSON.stringify(gitDefaultReq?.body))
  // 另起一个 clone 推一条新提交，本地应看到落后
  const other = path.join(tmp, 'other')
  execFileSync('git', ['clone', '-b', 'main', bare, other], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git(other, ['config', 'user.email', 'smoke@example.com'])
  git(other, ['config', 'user.name', 'smoke'])
  fs.appendFileSync(path.join(other, 'README.md'), 'new\n')
  git(other, ['add', '-A'])
  git(other, ['commit', '-m', 'newer'])
  git(other, ['push'])
  const chk2 = manager.check()
  check('self.check 远端有新提交 → 非 upToDate', chk2.upToDate === false && chk2.remote !== chk2.local, JSON.stringify(chk2))

  console.log(`\n结果：${passed} passed, ${failed} failed`)
  if (failed) process.exitCode = 1
} catch (err) {
  console.error('冒烟异常：', err)
  process.exitCode = 1
} finally {
  control.close()
  await new Promise((r) => setTimeout(r, 100))
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

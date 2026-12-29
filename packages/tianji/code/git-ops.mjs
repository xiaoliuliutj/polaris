/**
 * git / worktree 操作（PC 代码 worker）
 *
 * 布局约定（docs/PC-CODE-WORKER-DESIGN.md §5）：
 *   主工作副本：repoDir（main 分支）
 *   功能组 worktree：<worktreesDir>/<agentId>          分支 work/<agentId>
 *   tester worktree：<worktreesDir>/<agentId>-tester   每次 checkout --detach <devCommit>
 *   Epic 集成 worktree：<worktreesDir>/_epic/<epicId>  分支 epic/<epicId>
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export class GitError extends Error {
  constructor(message, extra = {}) {
    super(message)
    this.name = 'GitError'
    Object.assign(this, extra)
  }
}

export class ConflictError extends Error {
  constructor(message, conflicts = []) {
    super(message)
    this.name = 'ConflictError'
    this.conflicts = conflicts
  }
}

const FORBIDDEN_FILE = /(^|\/)(\.env(\..*)?|credentials?\.json|id_rsa|id_ed25519|.*\.pem|.*\.key)$/i
const LOCAL_EXCLUDE_RULES = [
  'node_modules/', '.gradle*', 'build/', 'dist/', '.cache/', '.npm/',
  '.yarn/cache/', '.pnpm-store/', '.parcel-cache/', '.turbo/', '.vite/',
  '.next/', 'coverage/', '.pytest_cache/', '__pycache__/', 'tmp/', '.tmp/',
]
const CACHE_READ_ERROR = /permission denied|access is denied|operation not permitted|permission error|cannot (?:open|read|stat)|could not (?:open|read|stat)|unable to (?:open|read|stat)|failed to (?:open|read|stat)|error (?:reading|opening|stat)|input\/output error|拒绝访问|权限错误|无法(?:读取|打开|访问)|读取失败|打开失败/i

export class GitOps {
  constructor({ repoDir, worktreesDir, log = console } = {}) {
    this.repoDir = path.resolve(String(repoDir || ''))
    this.worktreesDir = path.resolve(String(worktreesDir || path.join(path.dirname(this.repoDir), 'polaris-wt')))
    this.log = log
  }

  git(args, { cwd = this.repoDir, allowFail = false, timeout = 180000 } = {}) {
    const r = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' },
    })
    if (r.error) throw new GitError(`git ${args[0]} 执行失败：${r.error.message}`)
    const stdout = String(r.stdout || '').trim()
    const stderr = String(r.stderr || '').trim()
    if (r.status !== 0 && !allowFail) {
      throw new GitError(`git ${args.slice(0, 3).join(' ')} 失败：${(stderr || stdout).slice(0, 1000)}`, { stdout, stderr, status: r.status })
    }
    return { ok: r.status === 0, status: r.status, stdout, stderr }
  }

  ensureRepo() {
    if (!fs.existsSync(path.join(this.repoDir, '.git'))) {
      throw new GitError(`主仓库不存在或不是 git 仓库：${this.repoDir}`)
    }
  }

  fetch() { this.ensureRepo(); this.git(['fetch', 'origin', '--prune']) }

  revParse(ref, opts = {}) { return this.git(['rev-parse', ref], opts).stdout }

  originMain() { this.fetch(); return this.revParse('origin/main') }

  headSha(cwd) { return this.git(['rev-parse', 'HEAD'], { cwd }).stdout }

  currentBranch(cwd) { return this.git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd }).stdout }

  statusPorcelain(cwd) { return this.git(['status', '--porcelain'], { cwd }).stdout }

  isDirty(cwd) { return !!this.statusPorcelain(cwd) }

  branchExists(name) {
    return this.git(['show-ref', '--verify', '--quiet', `refs/heads/${name}`], { allowFail: true }).ok
  }

  worktreeExists(dir) {
    return fs.existsSync(path.join(dir, '.git'))
  }

  _ensureWorktreesDir() { fs.mkdirSync(this.worktreesDir, { recursive: true }) }

  /** 新 worktree 直接复用主仓库已装好的 node_modules（Windows junction / 其它平台 symlink），避免每个组重复安装依赖 */
  linkSharedNodeModules(dir) {
    const src = path.join(this.repoDir, 'node_modules')
    const dst = path.join(dir, 'node_modules')
    if (!fs.existsSync(src) || fs.existsSync(dst)) return
    fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir')
  }

  ensureLocalExclude(dir) {
    const gitDir = this.git(['rev-parse', '--git-dir'], { cwd: dir }).stdout
    const excludePaths = [
      path.join(path.resolve(dir, gitDir), 'info', 'exclude'),
      path.resolve(dir, this.git(['rev-parse', '--git-path', 'info/exclude'], { cwd: dir }).stdout),
    ]
    for (const absolutePath of new Set(excludePaths)) {
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true })
      const existing = fs.existsSync(absolutePath) ? fs.readFileSync(absolutePath, 'utf8') : ''
      const lines = existing.split(/\r?\n/)
      const missing = LOCAL_EXCLUDE_RULES.filter((rule) => !lines.includes(rule))
      if (missing.length) {
        const prefix = existing && !existing.endsWith('\n') ? '\n' : ''
        fs.appendFileSync(absolutePath, `${prefix}# Polaris worker local build and cache files\n${missing.join('\n')}\n`, 'utf8')
      }
    }
    return excludePaths[0]
  }

  pruneWorktrees() { try { this.git(['worktree', 'prune'], { allowFail: true }) } catch {} }

  groupPaths(agentId) {
    const safe = String(agentId || '').replace(/[^a-zA-Z0-9._-]/g, '-') || 'general'
    return { dir: path.join(this.worktreesDir, safe), branch: `work/${safe}`, agentId: safe }
  }

  testerPaths(agentId) {
    const safe = String(agentId || '').replace(/[^a-zA-Z0-9._-]/g, '-') || 'general'
    return { dir: path.join(this.worktreesDir, `${safe}-tester`), agentId: safe }
  }

  epicPaths(epicId) {
    const safe = String(epicId || '').replace(/[^a-zA-Z0-9._-]/g, '-') || 'epic'
    return { dir: path.join(this.worktreesDir, '_epic', safe), branch: `epic/${safe}`, epicId: safe }
  }

  /** 确保功能组 worktree 存在（不存在则从 origin/main 建分支） */
  ensureGroupWorktree(agentId, { base = 'origin/main' } = {}) {
    this.ensureRepo()
    this._ensureWorktreesDir()
    const { dir, branch } = this.groupPaths(agentId)
    if (this.worktreeExists(dir)) { this.linkSharedNodeModules(dir); this.ensureLocalExclude(dir); return { dir, branch } }
    this.pruneWorktrees()
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
    if (this.branchExists(branch)) this.git(['worktree', 'add', dir, branch])
    else this.git(['worktree', 'add', '-b', branch, dir, base])
    this.linkSharedNodeModules(dir)
    this.ensureLocalExclude(dir)
    return { dir, branch }
  }

  /** 确保 tester worktree 存在（detached；每次测试前 checkout 到待测 commit） */
  ensureTesterWorktree(agentId) {
    this.ensureRepo()
    this._ensureWorktreesDir()
    const { dir } = this.testerPaths(agentId)
    if (this.worktreeExists(dir)) { this.linkSharedNodeModules(dir); this.ensureLocalExclude(dir); return { dir } }
    this.pruneWorktrees()
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
    this.git(['worktree', 'add', '--detach', dir, 'origin/main'])
    this.linkSharedNodeModules(dir)
    this.ensureLocalExclude(dir)
    return { dir }
  }

  checkoutTester(dir, commit) {
    this.git(['reset', '--hard', 'HEAD'], { cwd: dir, allowFail: true })
    this.git(['clean', '-fd'], { cwd: dir, allowFail: true })
    this.git(['checkout', '--detach', '--force', commit], { cwd: dir })
    this.linkSharedNodeModules(dir)
    return this.headSha(dir)
  }

  /** 确保 Epic 集成 worktree 存在（分支 epic/<epicId> 从 origin/main 建） */
  ensureEpicWorktree(epicId, { base = 'origin/main' } = {}) {
    this.ensureRepo()
    this._ensureWorktreesDir()
    const { dir, branch } = this.epicPaths(epicId)
    if (this.worktreeExists(dir)) { this.linkSharedNodeModules(dir); this.ensureLocalExclude(dir); return { dir, branch } }
    this.pruneWorktrees()
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
    if (this.branchExists(branch)) this.git(['worktree', 'add', dir, branch])
    else this.git(['worktree', 'add', '-b', branch, dir, base])
    this.linkSharedNodeModules(dir)
    this.ensureLocalExclude(dir)
    return { dir, branch }
  }

  removeWorktree(dir) {
    if (!dir) return
    try { this.git(['worktree', 'remove', '--force', dir], { allowFail: true }) } catch {}
    try { if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    try { this.git(['worktree', 'prune'], { allowFail: true }) } catch {}
  }

  /** 把功能组分支/工作区同步到最新 origin/main（干净时 rebase；冲突抛 ConflictError） */
  syncToMain(cwd, { branch } = {}) {
    if (this.isDirty(cwd)) {
      // 未提交改动保留（被打断任务的成果）：不强行 rebase；交给任务说明
      return { synced: false, dirty: true }
    }
    this.fetch()
    try {
      this.git(['rebase', 'origin/main'], { cwd })
      return { synced: true, head: this.headSha(cwd) }
    } catch (err) {
      const files = this._conflictFiles(cwd)
      this.git(['rebase', '--abort'], { cwd, allowFail: true })
      throw new ConflictError(`rebase origin/main 冲突：${files.join(', ')}`, files)
    }
  }

  _conflictFiles(cwd) {
    const out = this.git(['diff', '--name-only', '--diff-filter=U'], { cwd, allowFail: true }).stdout
    return out.split('\n').map((x) => x.trim()).filter(Boolean)
  }

  /** 尝试 rebase 到指定上游，冲突则 abort 并抛出冲突文件 */
  rebaseOnto(cwd, upstream) {
    this.fetch()
    if (this.isDirty(cwd)) throw new GitError('工作区不干净，无法 rebase')
    try {
      this.git(['rebase', upstream], { cwd })
      return this.headSha(cwd)
    } catch {
      const files = this._conflictFiles(cwd)
      this.git(['rebase', '--abort'], { cwd, allowFail: true })
      throw new ConflictError(`rebase ${upstream} 冲突：${files.join(', ')}`, files)
    }
  }

  /** 把功能组分支切到 Epic 分支（要求组空闲且分支与 origin/main 同步） */
  checkoutEpicBase(agentId, epicBranch) {
    const { dir, branch } = this.groupPaths(agentId)
    if (!this.worktreeExists(dir)) this.ensureGroupWorktree(agentId)
    if (this.isDirty(dir)) throw new GitError(`功能组 ${agentId} 工作区不干净，不能开始 Epic 子任务`)
    const cur = this.headSha(this.repoDir)
    this.git(['checkout', '-B', branch, epicBranch], { cwd: dir })
    return { dir, branch, head: this.headSha(dir), prevMain: cur }
  }

  /** 自动 commit：返回 commit sha；无改动返回 null；含敏感文件抛错 */
  commitAll(cwd, message) {
    const status = this.statusPorcelain(cwd)
    if (!status) return null
    const paths = status.split('\n').map((l) => l.slice(3).trim().replace(/^"|"$/g, '')).filter(Boolean)
    const forbidden = paths.filter((p) => FORBIDDEN_FILE.test(p.replace(/\\/g, '/')))
    if (forbidden.length) throw new GitError(`工作区包含禁止提交的文件：${forbidden.join(', ')}`)
    try {
      this.git(['add', '-A'], { cwd })
    } catch (err) {
      const detail = [err?.message, err?.stderr, err?.stdout].filter(Boolean).join('\n')
      if (CACHE_READ_ERROR.test(detail)) {
        const related = paths.join(', ') || '(git add -A 未能确定路径)'
        throw new GitError(`git add -A 失败：${detail}\n这是构建缓存，请放在 worktree 外面。相关路径：${related}`, {
          stdout: err?.stdout || '', stderr: err?.stderr || '', status: err?.status, cause: err,
        })
      }
      throw err
    }
    const staged = this.git(['diff', '--cached', '--name-only'], { cwd }).stdout
    if (!staged) return null
    this.git(['-c', 'user.name=Polaris Worker', '-c', 'user.email=polaris-worker@local', 'commit', '-m', String(message).slice(0, 4000)], { cwd })
    return this.headSha(cwd)
  }

  changedFiles(cwd, from, to = 'HEAD') {
    const out = this.git(['diff', '--name-only', `${from}..${to}`], { cwd, allowFail: true }).stdout
    return out.split('\n').map((x) => x.trim()).filter(Boolean)
  }

  diffText(cwd, from, to = 'HEAD', max = 30000) {
    const out = this.git(['diff', '--no-color', `${from}..${to}`], { cwd, allowFail: true, timeout: 60000 }).stdout
    return out.length > max ? out.slice(0, max) + `\n…[diff 已截断，共 ${out.length} 字符]` : out
  }

  showCommit(cwd, commit, max = 20000) {
    const out = this.git(['show', '--stat', '--no-color', commit], { cwd, allowFail: true, timeout: 60000 }).stdout
    return out.length > max ? out.slice(0, max) + '\n…[已截断]' : out
  }

  /** 在 worktree 里把某分支合并进来（--no-ff）。冲突时 abort 并抛 ConflictError */
  mergeInWorktree(cwd, branch, { message = '' } = {}) {
    if (this.isDirty(cwd)) throw new GitError('工作区不干净，无法合并')
    try {
      this.git(['merge', '--no-ff', '--no-edit', branch], { cwd })
      return this.headSha(cwd)
    } catch (err) {
      const files = this._conflictFiles(cwd)
      this.git(['merge', '--abort'], { cwd, allowFail: true })
      if (files.length) throw new ConflictError(`合并 ${branch} 冲突：${files.join(', ')}`, files)
      throw err
    }
  }

  /** 在主工作副本把分支合入 main（不 push）。要求主副本干净且当前 main */
  mergeToMain(branch, { message = '' } = {}) {
    this.ensureRepo()
    const cur = this.currentBranch(this.repoDir)
    if (cur !== 'main') throw new GitError(`主仓库当前在 ${cur} 分支，不是 main`)
    if (this.isDirty(this.repoDir)) throw new GitError('主仓库工作区不干净，无法合并到 main')
    this.fetch()
    try {
      this.git(['merge', '--no-ff', '--no-edit', branch], { cwd: this.repoDir })
      return { commit: this.headSha(this.repoDir), branch }
    } catch (err) {
      const files = this._conflictFiles(this.repoDir)
      this.git(['merge', '--abort'], { cwd: this.repoDir, allowFail: true })
      if (files.length) throw new ConflictError(`合并 ${branch} 到 main 冲突：${files.join(', ')}`, files)
      throw err
    }
  }

  pushMain() {
    this.ensureRepo()
    this.git(['push', 'origin', 'main'], { cwd: this.repoDir, timeout: 180000 })
    return this.git(['rev-parse', 'HEAD'], { cwd: this.repoDir }).stdout
  }

  /** 在当前 worktree 写入契约文件并提交 */
  writeFilesAndCommit(cwd, files = [], message = 'contract') {
    for (const f of files) {
      const rel = String(f.path || '').replace(/\\/g, '/').replace(/^\.?\//, '')
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new GitError(`非法契约文件路径：${f.path}`)
      const abs = path.join(cwd, rel)
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, String(f.content ?? ''), 'utf8')
    }
    return this.commitAll(cwd, message)
  }

  hasRemote() {
    return this.git(['remote', 'get-url', 'origin'], { allowFail: true }).ok
  }
}

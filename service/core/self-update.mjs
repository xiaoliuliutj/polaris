/**
 * Polaris 自更新（两层边界：不可变核心 + 可进化外层）
 *
 * 两层：
 *   - 不可变核心（人工维护、只读）：项目根 supervisor.mjs / polaris.mjs / core/ / scripts/ / 配置 / data / releases / logs
 *   - 可进化外层（源码工作区 root，如 /opt/polaris/src 或本地仓库根）：service/ packages/ web/ docs/
 *
 * 分工：
 *   - 源码读写：self.list / self.read / self.write
 *       · 读：工作区源码可读；.env / config / data / releases / logs / node_modules 等不可读
 *       · 写：只允许 service/ packages/ web/ docs/（core/、scripts/、supervisor.mjs、polaris.mjs、
 *         package.json、配置等属不可变核心，拒绝写入）；service/auth.mjs、service/core/approvals.mjs、
 *         service/core/self-update.mjs 属安全层，只读；支持 expectedHash 乐观锁
 *   - 生效：self.update
 *       · action=deploy, mode=local：用核心自带 core/build-release.mjs 从工作区构建（内含 preflight）→
 *         交给 supervisor deploy（manifest 校验 → 预检 → svc.drain 排空 → 重启 → 健康检查 → 失败自动回滚）
 *       · action=deploy, mode=git：supervisor deployFromGit（clone → 核心 build-release → deploy）
 *       · action=rollback：supervisor rollback（回滚上一版）
 *   - 时机：在对话回合里调用时，不阻塞当前回复，挂到 onRunFinished 上，等回复落盘后再执行
 *   - 结果追溯：更新前写 data/self-update.json pending；服务重启后 reconcileOnBoot 读
 *     data/events.jsonl 里的 deploy_ok / deploy_failed / deploy_rollback / rollback 归档为 last
 *   - 权限：self.* 工具仅 owner 可用（tools.mjs ownerOnly），写/更新另经审批
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'

const MUTABLE_PREFIXES = ['service/', 'packages/', 'web/', 'docs/']
const PROTECTED_SEGMENTS = new Set([
  'node_modules', '.git', 'data', 'releases', 'logs', 'dist', 'config',
])
// 安全层：只读（可读不可写），不进自进化范围
const SECURITY_READONLY = new Set([
  'service/auth.mjs',
  'service/core/approvals.mjs',
  'service/core/self-update.mjs',
])
const MAX_READ_BYTES = 512 * 1024
const MAX_WRITE_BYTES = 1024 * 1024
const DEFAULT_AFTER_RUN_DELAY_MS = 800

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function controlRequest(port, method, pathname, body, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const payload = body === null || body === undefined ? null : JSON.stringify(body)
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method,
      headers: payload
        ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
        : {},
      timeout: timeoutMs,
    }, (res) => {
      let data = ''
      res.on('data', (c) => { data += c })
      res.on('end', () => {
        let json = null
        try { json = data ? JSON.parse(data) : {} } catch {}
        if (res.statusCode >= 200 && res.statusCode < 300 && json && json.ok !== false) {
          return resolve(json || {})
        }
        reject(new Error(json?.error || `supervisor 控制口返回 HTTP ${res.statusCode}`))
      })
    })
    req.on('timeout', () => { req.destroy(new Error('supervisor 控制口超时')) })
    req.on('error', (err) => reject(new Error('supervisor 控制口不可用：' + (err.message || err))))
    if (payload) req.write(payload)
    req.end()
  })
}

/**
 * 解析自更新用到的两个目录：
 *   - workspace：可写的源码工作区（self.write 写这里；self.update local 从这里构建）
 *       env POLARIS_SOURCE_DIR > config.selfUpdate.workspace > 默认
 *       默认：直接以仓库根运行时（有 .git 且带 core/）用仓库根，否则用 <项目根>/src
 *   - coreDir：不可变核心目录（core/build-release.mjs 所在处，只读使用）
 *       <项目根>/core 优先，其次 <release 根>/core
 */
export function resolveSelfUpdatePaths({ releaseRoot, config = {}, env = process.env } = {}) {
  const base = path.resolve(config?._root || releaseRoot)
  const coreCandidates = [path.join(base, 'core'), path.join(path.resolve(releaseRoot), 'core')]
  const coreDir = coreCandidates.find((dir) => fs.existsSync(path.join(dir, 'build-release.mjs'))) || coreCandidates[0]
  let workspace = ''
  if (env.POLARIS_SOURCE_DIR) workspace = path.resolve(env.POLARIS_SOURCE_DIR)
  else if (config?.selfUpdate?.workspace) workspace = path.resolve(base, config.selfUpdate.workspace)
  else if (fs.existsSync(path.join(base, '.git')) && fs.existsSync(path.join(base, 'core', 'build-release.mjs'))) workspace = base
  else if (fs.existsSync(path.join(path.resolve(releaseRoot), '.git')) && fs.existsSync(path.join(path.resolve(releaseRoot), 'core', 'build-release.mjs'))) workspace = path.resolve(releaseRoot)
  else workspace = path.join(base, 'src')
  return { workspace: path.resolve(workspace), coreDir: path.resolve(coreDir), projectRoot: base }
}

export class SelfUpdateManager {
  constructor({
    root,
    coreDir = null,
    config = {},
    dataDir,
    getConversation = () => null,
    log = () => {},
    afterRunDelayMs = DEFAULT_AFTER_RUN_DELAY_MS,
  } = {}) {
    if (!root) throw new Error('SelfUpdateManager 缺少 root')
    if (!dataDir) throw new Error('SelfUpdateManager 缺少 dataDir')
    this.root = path.resolve(root)
    this.coreDir = path.resolve(coreDir || path.join(this.root, 'core'))
    this.config = config || {}
    this.dataDir = path.resolve(dataDir)
    this.getConversation = getConversation
    this.log = (...args) => { try { log(...args) } catch {} }
    this.afterRunDelayMs = Math.max(0, Number(afterRunDelayMs) || 0)
    this.controlPort = Number(this.config.server?.controlPort || 17781)
    this.metaFile = path.join(this.dataDir, 'self-update.json')
    this.eventsFile = path.join(this.dataDir, 'events.jsonl')
    this.stateFile = path.join(this.dataDir, 'state.json')
  }

  /* ---------------- 路径与保护规则 ---------------- */

  _normalizeRel(rel) {
    const raw = String(rel ?? '').replace(/\\/g, '/').trim()
    if (!raw) return ''
    if (path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) throw new Error('只接受相对项目根的路径')
    const norm = path.posix.normalize(raw).replace(/^\.\/+/, '').replace(/\/+$/, '')
    if (norm === '..' || norm.startsWith('../')) throw new Error('路径不能跳出项目目录')
    return norm === '.' ? '' : norm
  }

  _abs(norm) {
    const abs = path.resolve(this.root, norm)
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) {
      throw new Error('路径不能跳出项目目录')
    }
    return abs
  }

  _isProtected(norm) {
    if (!norm) return false
    if (norm === 'polaris.config.json' || norm === 'polaris.config.local.json' || norm === '.env') return true
    const segs = norm.split('/')
    if (segs.some((seg) => PROTECTED_SEGMENTS.has(seg))) return true
    if (segs.some((seg) => seg.startsWith('.env'))) return true
    if (segs.some((seg) => seg.startsWith('polaris.config') && seg.endsWith('.json') && seg !== 'polaris.config.example.json')) return true
    return false
  }

  _isSecurityReadonly(norm) {
    return SECURITY_READONLY.has(norm)
  }

  /** 受限路径判断（供天枢本地执行器复用同一套保护规则） */
  isProtectedPath(rel) {
    try {
      return this._isProtected(this._normalizeRel(rel))
    } catch {
      return true
    }
  }

  _assertReadable(norm) {
    if (this._isProtected(norm)) throw new Error(`受限路径不可读取：${norm}`)
  }

  _assertWritable(norm) {
    if (!norm) throw new Error('缺少 path')
    if (this._isProtected(norm)) throw new Error(`受限路径不可修改：${norm}`)
    if (this._isSecurityReadonly(norm)) throw new Error(`安全层只读，不可修改：${norm}`)
    if (!MUTABLE_PREFIXES.some((prefix) => norm.startsWith(prefix))) {
      throw new Error('只允许修改 service/、packages/、web/、docs/ 下的文件（core/、scripts/、supervisor 与配置属不可变核心）')
    }
  }

  /* ---------------- 源码读写 ---------------- */

  list({ path: rel = '.' } = {}) {
    const norm = this._normalizeRel(rel)
    this._assertReadable(norm)
    const abs = this._abs(norm)
    const stat = fs.statSync(abs, { throwIfNoEntry: false })
    if (!stat) throw new Error(`路径不存在：${norm || '.'}`)
    if (!stat.isDirectory()) throw new Error(`不是目录：${norm}`)
    const entries = fs.readdirSync(abs, { withFileTypes: true }).map((entry) => {
      const childRel = norm ? `${norm}/${entry.name}` : entry.name
      const item = { name: entry.name, type: entry.isDirectory() ? 'dir' : 'file' }
      if (this._isProtected(childRel)) item.protected = true
      else if (this._isSecurityReadonly(childRel)) item.readonly = true
      return item
    }).slice(0, 500)
    return { path: norm || '.', entries }
  }

  read({ path: rel } = {}) {
    const norm = this._normalizeRel(rel)
    if (!norm) throw new Error('缺少 path')
    this._assertReadable(norm)
    const abs = this._abs(norm)
    const stat = fs.statSync(abs, { throwIfNoEntry: false })
    if (!stat || !stat.isFile()) throw new Error(`文件不存在：${norm}`)
    if (stat.size > MAX_READ_BYTES) throw new Error('文件过大（>512KB），自更新工具只读源码文本')
    const buf = fs.readFileSync(abs)
    return { path: norm, size: stat.size, sha256: sha256(buf), content: buf.toString('utf8') }
  }

  write({ path: rel, content, expectedHash, by = null } = {}) {
    const norm = this._normalizeRel(rel)
    this._assertWritable(norm)
    const abs = this._abs(norm)
    const stat = fs.statSync(abs, { throwIfNoEntry: false })
    if (stat?.isDirectory()) throw new Error('目标是目录，不能写入')
    const currentHash = stat?.isFile() ? sha256(fs.readFileSync(abs)) : null
    if (expectedHash !== undefined && expectedHash !== null && String(expectedHash) !== '') {
      if (String(expectedHash) !== (currentHash || '')) {
        throw new Error('文件已被修改（expectedHash 不一致），请重新 self.read 后再写')
      }
    }
    const buf = Buffer.from(String(content ?? ''), 'utf8')
    if (buf.length > MAX_WRITE_BYTES) throw new Error('单文件写入上限 1MB')
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, buf)
    this._appendOwnEvent('self_write', { path: norm, bytes: buf.length, by })
    return { ok: true, path: norm, bytes: buf.length, sha256: sha256(buf), by }
  }

  /* ---------------- git 状态 ---------------- */

  _git(args, timeout = 15000) {
    return execFileSync('git', ['-C', this.root, ...args], {
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  }

  gitInfo() {
    try {
      const fullCommit = this._git(['rev-parse', 'HEAD'])
      const commit = fullCommit.slice(0, 7)
      const branch = this._git(['rev-parse', '--abbrev-ref', 'HEAD'])
      const dirty = this._git(['status', '--porcelain']).split('\n').filter(Boolean)
      return { branch, commit, fullCommit, dirtyCount: dirty.length, dirty: dirty.slice(0, 20) }
    } catch (err) {
      return { error: String(err.message || err).slice(0, 300) }
    }
  }

  check({ ref = '' } = {}) {
    const info = this.gitInfo()
    if (info.error) throw new Error('无法读取 git 状态：' + info.error)
    const branch = String(ref || '').trim() || (info.branch && info.branch !== 'HEAD' ? info.branch : 'main')
    const out = this._git(['ls-remote', 'origin', `refs/heads/${branch}`], 25000)
    const remoteCommit = (out.split('\n')[0] || '').split(/\s+/)[0] || ''
    if (!remoteCommit) throw new Error(`远端没有分支：${branch}`)
    return {
      ref: branch,
      local: info.commit,
      localCommit: info.fullCommit,
      remote: remoteCommit.slice(0, 7),
      remoteCommit,
      upToDate: remoteCommit === info.fullCommit,
      dirtyCount: info.dirtyCount,
    }
  }

  /* ---------------- 状态与记录 ---------------- */

  _readJson(file, fallback) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      return data && typeof data === 'object' ? data : fallback
    } catch {
      return fallback
    }
  }

  _readState() {
    return this._readJson(this.stateFile, { current: '.', previous: null })
  }

  _readMeta() {
    const meta = this._readJson(this.metaFile, {})
    return { pending: meta.pending || null, last: meta.last || null }
  }

  _writeMeta(meta) {
    fs.mkdirSync(this.dataDir, { recursive: true })
    fs.writeFileSync(this.metaFile, JSON.stringify({ version: 1, ...meta }, null, 2), 'utf8')
  }

  _appendOwnEvent(type, detail = {}) {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true })
      fs.appendFileSync(this.eventsFile, JSON.stringify({ ts: new Date().toISOString(), type, ...detail }) + '\n')
    } catch {}
  }

  _control(method, pathname, body = null, timeoutMs = 120000) {
    return controlRequest(this.controlPort, method, pathname, body, timeoutMs)
  }

  /** 服务重启后把 pending 对照 supervisor 事件归档成 last（成功/失败/自动回滚） */
  reconcileOnBoot() {
    const meta = this._readMeta()
    if (!meta.pending) return meta
    const pending = meta.pending
    let result = null
    try {
      const lines = fs.readFileSync(this.eventsFile, 'utf8').split('\n').filter(Boolean)
      for (const line of lines) {
        let ev
        try { ev = JSON.parse(line) } catch { continue }
        if (String(ev.ts || '') < String(pending.at || '')) continue
        if (ev.type === 'deploy_ok') result = { ok: true, release: ev.release || null }
        else if (ev.type === 'deploy_failed') result = { ok: false, error: String(ev.error || '部署失败').slice(0, 300) }
        else if (ev.type === 'deploy_rollback') result = { ok: false, error: '新版本健康检查失败，已自动回滚', restored: ev.restored || null }
        else if (ev.type === 'rollback') result = { ok: !!ev.healthy, release: ev.to || null, note: `已回滚到 ${ev.to}` }
      }
    } catch {}
    if (!result) return meta
    meta.last = {
      at: new Date().toISOString(),
      action: pending.action || 'deploy',
      mode: pending.mode || null,
      ref: pending.ref || null,
      by: pending.by || null,
      from: pending.from || null,
      ...result,
    }
    meta.pending = null
    this._writeMeta(meta)
    this._appendOwnEvent('self_update_result', meta.last)
    return meta
  }

  async status() {
    const meta = this.reconcileOnBoot()
    const state = this._readState()
    let control = null
    try {
      control = await this._control('GET', '/status', null, 8000)
    } catch (err) {
      control = { error: String(err.message || err) }
    }
    return {
      release: state.current || null,
      previous: state.previous || null,
      healthy: control?.health?.ok ?? null,
      supervisor: control?.supervisorPid ?? null,
      service: control?.serviceControl || null,
      controlError: control?.error || null,
      workspace: this.root,
      workspaceExists: fs.existsSync(this.root),
      coreDir: this.coreDir,
      git: this.gitInfo(),
      pending: meta.pending || null,
      lastUpdate: meta.last || null,
    }
  }

  /* ---------------- 自更新动作 ---------------- */

  _waitIdle(maxMs = 5000) {
    const conv = this.getConversation?.()
    if (!conv || typeof conv.activeCount !== 'function') return Promise.resolve()
    return new Promise((resolve) => {
      const started = Date.now()
      const timer = setInterval(() => {
        let active = 0
        try { active = conv.activeCount() } catch {}
        if (active === 0 || Date.now() - started >= maxMs) {
          clearInterval(timer)
          resolve()
        }
      }, 100)
      timer.unref?.()
    })
  }

  /** 统一入口：action=deploy（mode=local|git）或 action=rollback；对话回合中自动延后到回合结束 */
  async requestUpdate({ action = 'deploy', mode = 'local', ref = '', runId = null, by = null } = {}) {
    const act = String(action || 'deploy').toLowerCase()
    if (!['deploy', 'rollback'].includes(act)) throw new Error('action 只能是 deploy 或 rollback')
    const md = String(mode || 'local').toLowerCase()
    if (act === 'deploy' && !['local', 'git'].includes(md)) throw new Error('mode 只能是 local 或 git')
    if (act === 'deploy' && md === 'local' && this.config?.code?.enabled) throw new Error('已启用 PC 代码执行面：仅允许从 git 部署（mode=git）')
    const refValue = String(ref || '').trim()
    const meta = { action: act, mode: act === 'deploy' ? md : null, ref: refValue || null, by: by || null }
    const job = () => (act === 'rollback' ? this._deployRollback(meta) : this._deployVersion({ ...meta, mode: md, ref: refValue }))

    if (runId) {
      const conv = this.getConversation?.()
      if (conv && typeof conv.onRunFinished === 'function' && conv.activeCount?.() > 0) {
        const hooked = conv.onRunFinished(runId, () => {
          // 等回复发出、本轮 activeRuns 清空后再更新（等价 Jarvis 等当前回合结束落盘后重启）
          setTimeout(async () => {
            try {
              await this._waitIdle()
              await this._runJob(job, meta)
            } catch (err) {
              this.log('after-run self-update failed:', err?.message || err)
            }
          }, this.afterRunDelayMs)
        })
        if (hooked) {
          return {
            scheduled: true,
            action: act,
            mode: meta.mode,
            ref: meta.ref || null,
            message: '已安排：本轮回复发出后自动执行自更新；新版本健康检查不通过会自动回滚到上一版',
          }
        }
      }
    }
    return this._runJob(job, meta)
  }

  async _runJob(job, meta) {
    try {
      const result = await job()
      // 正常 deploy 成功时本进程会被 supervisor 重启，走不到这里；未重启场景（测试/模拟）补记
      this._finishMeta(meta, { ok: true, release: result?.current || result?.release || null, commit: result?.commit || null })
      return result
    } catch (err) {
      this._finishMeta(meta, { ok: false, error: String(err?.message || err).slice(0, 500) })
      throw err
    }
  }

  _finishMeta(meta, result) {
    const cur = this._readMeta()
    cur.last = { at: new Date().toISOString(), ...meta, ...result }
    cur.pending = null
    this._writeMeta(cur)
  }

  _beginPending(meta) {
    const from = this._readState().current || null
    const pending = { at: new Date().toISOString(), ...meta, from }
    this._writeMeta({ ...this._readMeta(), pending })
    return pending
  }

  async _deployVersion(meta) {
    if (meta.mode !== 'git') {
      if (!fs.existsSync(this.root)) throw new Error(`源码工作区不存在：${this.root}`)
      if (!fs.existsSync(path.join(this.coreDir, 'build-release.mjs'))) {
        throw new Error(`核心构建脚本缺失：${path.join(this.coreDir, 'build-release.mjs')}`)
      }
    }
    // git 模式未指定 ref 时默认用源码工作区当前分支（避免落到配置里的 stable 通道/旧 main）
    let gitRef = meta.ref || ''
    if (meta.mode === 'git' && !gitRef) {
      const info = this.gitInfo()
      if (info.branch && info.branch !== 'HEAD') gitRef = info.branch
    }
    const effective = { ...meta, ref: gitRef || null }
    this._beginPending(effective)
    this.log(`self-update begin: ${effective.mode}${gitRef ? ' ' + gitRef : ''} by=${effective.by || '-'}`)
    if (effective.mode === 'git') {
      const res = await this._control('POST', '/deployFromGit', gitRef ? { ref: gitRef } : {}, 900000)
      return { ok: true, ...res }
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-selfupdate-'))
    const out = path.join(tmp, 'release')
    try {
      // 1) 核心自带 build-release 从工作区构建（内部跑 preflight 静态检查；不执行工作区里的构建脚本）
      execFileSync(process.execPath, [path.join(this.coreDir, 'build-release.mjs'), '--source', this.root, out], {
        cwd: this.coreDir,
        stdio: 'pipe',
        timeout: 300000,
      })
      // 2) 交给 supervisor：manifest 校验 → 预检 → drain → 重启 → 健康检查 → 失败自动回滚
      const res = await this._control('POST', '/deploy', { dir: out }, 300000)
      return { ok: true, ...res }
    } catch (err) {
      const stderr = err?.stderr ? String(err.stderr).slice(0, 1500) : ''
      throw new Error(String(err?.message || err).slice(0, 1500) + (stderr ? `\n${stderr}` : ''))
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
    }
  }

  async _deployRollback(meta) {
    this._beginPending(meta)
    this.log(`self-update rollback by=${meta.by || '-'}`)
    const res = await this._control('POST', '/rollback', {}, 300000)
    return { ok: true, ...res }
  }
}

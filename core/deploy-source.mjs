/**
 * 部署来源解析（不可变核心自带）：把 git 仓库 / 远程 artifact 变成可交给 supervisor deploy(dir) 的本地 release 目录。
 *
 * 供 supervisor.mjs 调用（P0 契约 §2 / 设计 §20.3）：
 *   fetchGitRelease({ repo, ref, channel, root, coreDir, workDir, log }) → { releaseDir, ref, commit, version, cleanup }
 *   fetchArtifactRelease({ url, sha256, workDir, log }) → { releaseDir, sha256, cleanup }
 *
 * git 模式：clone → （package-lock 有变化时在 root 执行 npm ci --omit=dev）→ 核心自带 build-release 构建 → release 目录
 * artifact 模式：下载 .tar.gz → sha256 校验（给了才校验）→ 解包 → 找到含 service/index.mjs 的目录
 * 校验依赖链：release 目录内的 manifest.json / treeHash 由 supervisor.deploy() 再校验一次。
 *
 * 注意：构建只用核心自带的 core/build-release.mjs（不执行被部署仓库里的构建脚本）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const DEFAULT_REPO = 'https://github.com/xiaoliuliutj/polaris.git'

const CORE_DIR = path.dirname(fileURLToPath(import.meta.url))

function run(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim()
  } catch (err) {
    const text = [err.stdout, err.stderr, err.message].filter(Boolean).join('\n').trim()
    const shortArgs = args.map((a) => (String(a).length > 80 ? String(a).slice(0, 80) + '…' : a)).slice(0, 4).join(' ')
    throw new Error(`${cmd} ${shortArgs} 失败：${text.slice(0, 2000)}`)
  }
}

function makeCleanup(workDir) {
  return () => {
    try { fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }) } catch {}
  }
}

/** 通道 → 分支：latest → main；stable → stable。显式给的 ref（分支/tag）优先。 */
export function resolveChannelRef(ref, channel = 'stable') {
  if (ref) return String(ref)
  return channel === 'latest' ? 'main' : 'stable'
}

/**
 * 从 git 仓库拉取并构建一个 release。
 * @param {{repo?: string, ref?: string, channel?: string, root?: string|null, coreDir?: string, workDir?: string, log?: Function}} opts
 */
export function fetchGitRelease({ repo = DEFAULT_REPO, ref, channel = 'stable', root = null, coreDir, workDir, log } = {}) {
  const target = resolveChannelRef(ref, channel)
  const dir = workDir || fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-deploy-git-'))
  fs.mkdirSync(dir, { recursive: true })
  const srcDir = path.join(dir, 'src')
  const releaseDir = path.join(dir, 'release')
  const cleanup = makeCleanup(dir)
  const core = coreDir || CORE_DIR
  try {
    log?.(`git clone ${repo} @ ${target}`)
    run('git', ['clone', '--depth', '1', '--branch', target, repo, srcDir], { timeout: 300000 })
    let commit = ''
    try { commit = run('git', ['rev-parse', '--short', 'HEAD'], { cwd: srcDir, timeout: 30000 }) } catch {}
    let version = '0.0.0'
    try {
      version = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8')).version || version
    } catch {}

    // 依赖有变化时在稳定根目录执行 npm ci（release 目录靠共享 node_modules 链接运行）
    if (root) {
      const newLock = path.join(srcDir, 'package-lock.json')
      const curLock = path.join(root, 'package-lock.json')
      const newText = fs.existsSync(newLock) ? fs.readFileSync(newLock, 'utf8') : ''
      const curText = fs.existsSync(curLock) ? fs.readFileSync(curLock, 'utf8') : ''
      if (newText && newText !== curText) {
        log?.('package-lock.json 有变化，执行 npm ci --omit=dev')
        // npm ci 按根目录 package.json 校验依赖；根 package.json 必须与源码同步，否则新增依赖不会安装
        const newPkg = path.join(srcDir, 'package.json')
        if (fs.existsSync(newPkg)) {
          try { fs.writeFileSync(path.join(root, 'package.json'), fs.readFileSync(newPkg, 'utf8'), 'utf8') } catch {}
        }
        run('npm', ['ci', '--omit=dev'], { cwd: root, timeout: 900000 })
        try { fs.writeFileSync(curLock, newText, 'utf8') } catch {}
      }
    }

    log?.('build-release')
    run(process.execPath, [path.join(core, 'build-release.mjs'), '--source', srcDir, releaseDir], { cwd: core, timeout: 300000 })
    if (!fs.existsSync(path.join(releaseDir, 'service', 'index.mjs'))) {
      throw new Error('release 构建结果缺少 service/index.mjs')
    }
    return { releaseDir, ref: target, commit, version, cleanup }
  } catch (err) {
    cleanup()
    throw err
  }
}

function findReleaseRoot(extractDir) {
  const isRelease = (d) => fs.existsSync(path.join(d, 'service', 'index.mjs'))
  if (isRelease(extractDir)) return extractDir
  const entries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((e) => e.isDirectory())
  for (const entry of entries) {
    const sub = path.join(extractDir, entry.name)
    if (isRelease(sub)) return sub
  }
  for (const entry of entries) {
    const sub = path.join(extractDir, entry.name)
    for (const inner of fs.readdirSync(sub, { withFileTypes: true })) {
      if (!inner.isDirectory()) continue
      const d = path.join(sub, inner.name)
      if (isRelease(d)) return d
    }
  }
  throw new Error('artifact 解包后找不到 release（缺少 service/index.mjs）')
}

/**
 * 下载 artifact（release 目录打成的 .tar.gz）并解包。
 * @param {{url: string, sha256?: string, workDir?: string, log?: Function}} opts
 */
export async function fetchArtifactRelease({ url, sha256 = '', workDir, log } = {}) {
  if (!url) throw new Error('缺少 artifact url')
  const dir = workDir || fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-deploy-artifact-'))
  fs.mkdirSync(dir, { recursive: true })
  const cleanup = makeCleanup(dir)
  try {
    log?.(`download ${url}`)
    const res = await fetch(url)
    if (!res.ok) throw new Error(`artifact 下载失败：HTTP ${res.status}`)
    const buf = Buffer.from(await res.arrayBuffer())
    const actualSha = crypto.createHash('sha256').update(buf).digest('hex')
    if (sha256 && String(sha256).toLowerCase() !== actualSha) {
      throw new Error(`artifact sha256 不一致（期望 ${sha256}，实际 ${actualSha}），拒绝部署`)
    }
    const file = path.join(dir, 'artifact.tar.gz')
    fs.writeFileSync(file, buf)
    const extractDir = path.join(dir, 'extract')
    fs.mkdirSync(extractDir, { recursive: true })
    // 用相对路径 + cwd 调 tar：GNU tar 会把带盘符的绝对路径当成远程主机（Windows / Git Bash）
    run('tar', ['-xzf', path.basename(file), '-C', path.basename(extractDir)], { cwd: dir, timeout: 300000 })
    const releaseDir = findReleaseRoot(extractDir)
    return { releaseDir, sha256: actualSha, cleanup }
  } catch (err) {
    cleanup()
    throw err
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === 'git') {
    const job = fetchGitRelease({ ref: rest[0] || undefined, log: (m) => console.log('[deploy-source]', m) })
    console.log(JSON.stringify({ releaseDir: job.releaseDir, ref: job.ref, commit: job.commit, version: job.version }))
  } else if (cmd === 'artifact') {
    const job = await fetchArtifactRelease({ url: rest[0], sha256: rest[1] || '', log: (m) => console.log('[deploy-source]', m) })
    console.log(JSON.stringify({ releaseDir: job.releaseDir, sha256: job.sha256 }))
  } else {
    console.log('用法: node core/deploy-source.mjs git [ref] | artifact <url> [sha256]')
  }
}

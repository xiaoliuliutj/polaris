/**
 * 部署来源冒烟（deploy-source.mjs）：
 *   1. fetchGitRelease：本地 git 仓库 → clone → build-release → 合法 release（manifest / treeHash）
 *   2. fetchArtifactRelease：本地 HTTP 提供 .tar.gz → 下载 → sha256 校验（对/错）→ 解包找到 release
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { computeTreeHash } from '../core/release.mjs'
import { fetchGitRelease, fetchArtifactRelease, resolveChannelRef } from '../core/deploy-source.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}
function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-deploy-src-'))
let server = null
try {
  check('通道映射：latest→main / stable→stable / 显式 ref 优先',
    resolveChannelRef('', 'latest') === 'main' && resolveChannelRef('', 'stable') === 'stable' && resolveChannelRef('v0.3.1', 'latest') === 'v0.3.1')

  // 构造最小可构建的 git 仓库（复制仓库必需文件，不复制 node_modules / data 等）
  const repoDir = path.join(tmp, 'fixture-repo')
  fs.mkdirSync(repoDir, { recursive: true })
  const COPY = ['service', 'packages/shared', 'packages/tianji', 'web', 'package.json', 'polaris.config.example.json', 'README.md', 'docs/IMPLEMENTATION.md']
  for (const rel of COPY) {
    const from = path.join(ROOT, rel)
    if (!fs.existsSync(from)) continue
    const to = path.join(repoDir, rel)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.cpSync(from, to, { recursive: true })
  }
  // 被部署仓库自带的 scripts/ 构建脚本绝不能被核心执行（执行了就失败）
  fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'scripts', 'build-release.mjs'), 'process.exit(97)\n')
  fs.writeFileSync(path.join(repoDir, 'scripts', 'preflight.mjs'), 'process.exit(97)\n')
  git(['init'], repoDir)
  git(['config', 'user.email', 'smoke@polaris.local'], repoDir)
  git(['config', 'user.name', 'smoke'], repoDir)
  git(['add', '-A'], repoDir)
  git(['commit', '-m', 'fixture'], repoDir)
  git(['branch', '-M', 'main'], repoDir)

  // 1) git 来源
  const gitWork = path.join(tmp, 'gitwork')
  const job = fetchGitRelease({ repo: repoDir, ref: 'main', root: null, workDir: gitWork, log: () => {} })
  check('git 来源：产出 release（service/index.mjs）', fs.existsSync(path.join(job.releaseDir, 'service', 'index.mjs')))
  const manifestFile = path.join(job.releaseDir, 'manifest.json')
  const manifest = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, 'utf8')) : {}
  const hash = computeTreeHash(job.releaseDir).hash
  check('git 来源：manifest.treeHash 与内容一致', manifest.treeHash === hash, `${manifest.treeHash} vs ${hash}`)
  check('git 来源：commit / ref 信息', job.ref === 'main' && /^[0-9a-f]{4,}$/.test(job.commit || ''), `${job.ref} ${job.commit}`)
  check('git 来源：构建只用核心自带脚本（未执行被部署仓库 scripts/）', fs.existsSync(path.join(job.releaseDir, 'service', 'index.mjs')))

  // 2) artifact 来源：把上面的 release 打成 tar.gz（相对路径 + cwd，避开 GNU tar 的盘符问题）
  const tarFile = path.join(tmp, 'artifact.tar.gz')
  execFileSync('tar', ['-czf', path.basename(tarFile), '-C', path.relative(tmp, job.releaseDir), '.'], { cwd: tmp, stdio: 'pipe' })
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(tarFile)).digest('hex')
  const tarBuffer = fs.readFileSync(tarFile)
  server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/gzip' })
    res.end(tarBuffer)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/artifact.tar.gz`

  job.cleanup()
  const artWork = path.join(tmp, 'artwork')
  const art = await fetchArtifactRelease({ url, sha256, workDir: artWork, log: () => {} })
  check('artifact 来源：解包找到 release', fs.existsSync(path.join(art.releaseDir, 'service', 'index.mjs')))
  check('artifact 来源：sha256 记录正确', art.sha256 === sha256)
  art.cleanup()

  let badErr = null
  try {
    await fetchArtifactRelease({ url, sha256: '0'.repeat(64) })
  } catch (err) { badErr = err }
  check('artifact 来源：sha256 不符拒绝部署', !!badErr && String(badErr.message).includes('sha256'), String(badErr?.message))

  console.log(`\n结果：${passed} passed, ${failed} failed`)
  if (failed) process.exitCode = 1
} catch (err) {
  console.error('冒烟异常：', err)
  process.exitCode = 1
} finally {
  try { server?.close() } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }) } catch {}
}

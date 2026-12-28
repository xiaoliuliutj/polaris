/**
 * 组装一个可部署 release 目录（不可变核心自带，P0 契约 §2）
 *
 * 用法：
 *   node core/build-release.mjs [输出目录]
 *   node core/build-release.mjs --source <源码目录> [输出目录]
 *
 * 默认源码目录 = 项目根（core/ 的上一级）；默认输出 = <源码目录>/dist/polaris-<version>
 * release 内容：service / packages / web / package.json / 配置模板 / 文档
 * 不包含：core / scripts / data / logs / releases / node_modules / 本地配置
 * （核心不随 release 发布，只在项目根以不可变方式运行）
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { computeTreeHash } from './release.mjs'

const CORE_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_SOURCE = path.resolve(CORE_DIR, '..')

const COPY = [
  'service',
  'packages/tianji',
  'packages/shared',
  'packages/tianquan/web',
  'web',
  'package.json',
  'polaris.config.example.json',
  'README.md',
  'docs/IMPLEMENTATION.md',
]

export function parseBuildArgs(argv = []) {
  let source = ''
  let out = ''
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--source') { source = argv[++i] || ''; continue }
    if (arg.startsWith('--source=')) { source = arg.slice('--source='.length); continue }
    if (arg === '--out') { out = argv[++i] || ''; continue }
    if (arg.startsWith('--out=')) { out = arg.slice('--out='.length); continue }
    if (!arg.startsWith('-') && !out) out = arg
  }
  return { source, out }
}

export function buildRelease({ source, out, log = null } = {}) {
  const sourceDir = path.resolve(source || DEFAULT_SOURCE)
  if (!fs.existsSync(path.join(sourceDir, 'package.json'))) {
    throw new Error(`源码目录无效（缺少 package.json）：${sourceDir}`)
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(sourceDir, 'package.json'), 'utf8'))
  const outDir = path.resolve(out || path.join(sourceDir, 'dist', `polaris-${pkg.version}`))
  if (outDir === sourceDir) throw new Error('输出目录不能是源码目录')

  if (fs.existsSync(outDir)) fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })

  for (const rel of COPY) {
    const from = path.join(sourceDir, rel)
    const to = path.join(outDir, rel)
    if (!fs.existsSync(from)) continue
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.cpSync(from, to, { recursive: true })
  }

  // 复制 Android 工程（可选，不参与服务端运行）
  const android = path.join(sourceDir, 'packages/tianquan/android')
  if (fs.existsSync(android)) {
    fs.cpSync(android, path.join(outDir, 'packages/tianquan/android'), { recursive: true })
  }

  try {
    const check = execFileSync(process.execPath, [path.join(CORE_DIR, 'preflight.mjs'), '--root', outDir], {
      cwd: CORE_DIR,
      stdio: 'pipe',
      timeout: 120000,
    })
    if (log) log(check.toString().trim())
  } catch (err) {
    const detail = [err.stdout, err.stderr, err.message].filter(Boolean).join('\n')
    throw new Error('release 预检失败：\n' + detail)
  }

  // 版本可追溯：记录构建来源 commit 与是否 dirty（没有 .git 时为 null）
  let gitCommit = null
  let gitDirty = false
  try {
    gitCommit = execFileSync('git', ['-C', sourceDir, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() || null
    gitDirty = !!execFileSync('git', ['-C', sourceDir, 'status', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch {}

  const tree = computeTreeHash(outDir)
  const manifest = {
    component: 'service',
    version: pkg.version,
    releaseId: `service-${pkg.version}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`,
    builtAt: new Date().toISOString(),
    node: pkg.engines?.node || '>=22',
    gitCommit,
    gitDirty,
    treeHash: tree.hash,
    files: COPY.filter((rel) => fs.existsSync(path.join(sourceDir, rel))),
  }
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  return { outDir, manifest }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { source, out } = parseBuildArgs(process.argv.slice(2))
    const result = buildRelease({ source, out, log: (text) => console.log(text) })
    console.log(`release 已生成：${result.outDir}`)
    console.log(`manifest：${path.join(result.outDir, 'manifest.json')}`)
  } catch (err) {
    console.error(err?.message || err)
    process.exit(1)
  }
}

/**
 * 发布/重启前检查（不可变核心自带）
 *
 * 只做静态检查，不启动服务：
 *   - .mjs/.js 语法
 *   - 配置 JSON 解析
 *   - 关键入口存在
 *
 * 用法：node core/preflight.mjs [--root <目标目录>]
 * 默认目标目录 = core/ 的上一级（项目根）；supervisor 部署前以 --root <release> 调用。
 * 失败退出码 1；supervisor deploy 会拒绝切换。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const coreDir = path.dirname(fileURLToPath(import.meta.url))
const rootArgIndex = process.argv.indexOf('--root')
const ROOT = rootArgIndex >= 0
  ? path.resolve(process.argv[rootArgIndex + 1])
  : path.resolve(coreDir, '..')
const CHECK_DIRS = ['service', 'packages', 'scripts', 'core', 'web']
const ROOT_FILES = ['polaris.mjs', 'supervisor.mjs']
const SKIP_DIRS = new Set(['node_modules', 'data', 'releases', 'logs', '.git', 'android', 'build', '.gradle'])
const CONFIG_FILES = ['polaris.config.json']

const files = []
const failures = []

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full)
    } else if (/\.(mjs|js)$/.test(entry.name)) {
      files.push(full)
    }
  }
}

for (const dir of CHECK_DIRS) {
  const full = path.join(ROOT, dir)
  if (fs.existsSync(full)) walk(full)
}
for (const file of ROOT_FILES) {
  const full = path.join(ROOT, file)
  if (fs.existsSync(full)) files.push(full)
}

for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe', timeout: 10000 })
  } catch (err) {
    const text = [err.stdout, err.stderr, err.message].filter(Boolean).join('\n').slice(0, 2000)
    failures.push(`语法错误：${path.relative(ROOT, file)}\n${text}`)
  }
}

for (const name of CONFIG_FILES) {
  const file = path.join(ROOT, name)
  if (!fs.existsSync(file)) continue
  try {
    JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    failures.push(`配置 JSON 解析失败：${name}\n${err.message}`)
  }
}

for (const required of ['service/index.mjs', 'packages/shared/protocol.mjs']) {
  if (!fs.existsSync(path.join(ROOT, required))) failures.push(`缺少入口：${required}`)
}

if (failures.length) {
  console.error(`❌ 预检失败（${failures.length} 项）\n`)
  console.error(failures.join('\n\n'))
  process.exit(1)
}
console.log(`✅ 预检通过：${files.length} 个文件`)

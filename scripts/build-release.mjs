/**
 * 组装一个可部署 release 目录（P0 契约 §2）
 *
 * 用法：node scripts/build-release.mjs [输出目录]
 * 默认输出：dist/polaris-<version>
 *
 * release 内容：service / packages / web / package.json / 配置模板 / 文档
 * 不包含：data / logs / releases / node_modules / 本地配置
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { computeTreeHash } from '../packages/shared/release.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const out = path.resolve(process.argv[2] || path.join(ROOT, 'dist', `polaris-${pkg.version}`))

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

if (fs.existsSync(out)) {
  fs.rmSync(out, { recursive: true, force: true })
}
fs.mkdirSync(out, { recursive: true })

for (const rel of COPY) {
  const from = path.join(ROOT, rel)
  const to = path.join(out, rel)
  if (!fs.existsSync(from)) continue
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.cpSync(from, to, { recursive: true })
}

// 复制 Android 工程（可选，不参与服务端运行）
const android = path.join(ROOT, 'packages/tianquan/android')
if (fs.existsSync(android)) {
  fs.cpSync(android, path.join(out, 'packages/tianquan/android'), { recursive: true })
}

try {
  const check = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'preflight.mjs'), '--root', out], {
    cwd: ROOT,
    stdio: 'pipe',
    timeout: 120000,
  })
  console.log(check.toString().trim())
} catch (err) {
  console.error('release 预检失败：')
  console.error([err.stdout, err.stderr, err.message].filter(Boolean).join('\n'))
  process.exit(1)
}

const tree = computeTreeHash(out)
const manifest = {
  component: 'service',
  version: pkg.version,
  releaseId: `service-${pkg.version}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`,
  builtAt: new Date().toISOString(),
  node: pkg.engines?.node || '>=22',
  treeHash: tree.hash,
  files: COPY.filter((rel) => fs.existsSync(path.join(ROOT, rel))),
}
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
console.log(`release 已生成：${out}`)
console.log(`manifest：${path.join(out, 'manifest.json')}`)

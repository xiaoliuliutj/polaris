/**
 * Release 目录哈希（不可变核心自带副本）
 *
 * 对目录内所有文件按相对路径排序后计算 sha256；跳过运行时/构建产物。
 * 核心（supervisor / build-release）只 import 本文件，不依赖可进化的 packages/shared。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const SKIP_DIRS = new Set([
  'node_modules', 'data', 'logs', 'releases', 'dist', '.git', 'build', '.gradle',
])
const SKIP_FILES = new Set(['manifest.json'])

function walk(dir, root, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    const rel = path.relative(root, full).split(path.sep).join('/')
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, root, out)
    } else if (entry.isFile() && !SKIP_FILES.has(entry.name)) {
      out.push({ full, rel })
    }
  }
}

export function computeTreeHash(root) {
  const files = []
  walk(root, root, files)
  files.sort((a, b) => a.rel.localeCompare(b.rel))
  const hash = crypto.createHash('sha256')
  for (const file of files) {
    const content = fs.readFileSync(file.full)
    hash.update(file.rel)
    hash.update('\0')
    hash.update(crypto.createHash('sha256').update(content).digest('hex'))
    hash.update('\n')
  }
  return { hash: hash.digest('hex'), files: files.length }
}

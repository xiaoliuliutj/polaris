/** 兼容入口：release 构建实现已收进不可变核心 core/build-release.mjs。 */
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const coreScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'core', 'build-release.mjs')
try {
  execFileSync(process.execPath, [coreScript, ...process.argv.slice(2)], { stdio: 'inherit' })
} catch (err) {
  process.exit(typeof err.status === 'number' ? err.status : 1)
}

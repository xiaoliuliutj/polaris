/**
 * 手动执行数据迁移。
 * 用法：node scripts/migrate.mjs [--data <data目录>]
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runMigrations, readSchema } from '../service/core/migrate.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const index = args.indexOf('--data')
const DATA = index >= 0 ? path.resolve(args[index + 1]) : path.join(ROOT, 'data')

try {
  const result = await runMigrations(DATA)
  console.log(JSON.stringify({ ...result, schema: readSchema(DATA) }, null, 2))
} catch (err) {
  console.error('迁移失败：', err.message)
  process.exit(1)
}

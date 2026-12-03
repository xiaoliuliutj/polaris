/**
 * 数据 schema 版本与迁移（P0 契约 §3 的最小实现）
 *
 * - data/schema.json: { schemaVersion, applied: [{ id, at }] }
 * - 启动时比较版本；升级前整目录备份到 data/backups/pre-migrate-<ts>
 * - 只向前迁移；数据版本高于代码时拒绝启动
 */
import fs from 'node:fs'
import path from 'node:path'
import { SCHEMA_VERSION, MIGRATIONS } from '../migrations/index.mjs'
import { readJson, writeJson, ensureDir } from './json-store.mjs'

export function readSchema(dataDir) {
  return readJson(path.join(dataDir, 'schema.json'), { schemaVersion: 0, applied: [] })
}

function hasExistingData(dataDir) {
  return ['auth', 'users'].some((name) => fs.existsSync(path.join(dataDir, name)))
}

function backupData(dataDir) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dest = path.join(dataDir, 'backups', `pre-migrate-${stamp}`)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.cpSync(dataDir, dest, {
    recursive: true,
    filter: (src) => !src.startsWith(path.join(dataDir, 'backups')),
  })
  return dest
}

export async function runMigrations(dataDir, { logger = console } = {}) {
  ensureDir(dataDir)
  const schema = readSchema(dataDir)
  const from = Number(schema.schemaVersion) || 0

  if (from > SCHEMA_VERSION) {
    throw new Error(`数据 schemaVersion=${from} 高于代码支持的 ${SCHEMA_VERSION}，拒绝启动`)
  }
  if (from === SCHEMA_VERSION) return { from, to: from, applied: [] }

  // 新库：直接写当前版本，不跑基线迁移
  if (from === 0 && !hasExistingData(dataDir)) {
    writeJson(path.join(dataDir, 'schema.json'), {
      schemaVersion: SCHEMA_VERSION,
      applied: [],
      updatedAt: new Date().toISOString(),
    })
    logger.log?.(`[migrate] new data dir, schemaVersion=${SCHEMA_VERSION}`)
    return { from: 0, to: SCHEMA_VERSION, applied: [] }
  }

  const backup = backupData(dataDir)
  logger.log?.(`[migrate] backup: ${backup}`)

  const applied = Array.isArray(schema.applied) ? [...schema.applied] : []
  const doneIds = new Set(applied.map((row) => row.id))
  const ran = []
  for (const migration of MIGRATIONS) {
    if (doneIds.has(migration.id)) continue
    await migration.up({ dataDir })
    applied.push({ id: migration.id, at: new Date().toISOString() })
    ran.push(migration.id)
    logger.log?.(`[migrate] applied ${migration.id}`)
  }

  writeJson(path.join(dataDir, 'schema.json'), {
    schemaVersion: SCHEMA_VERSION,
    applied,
    updatedAt: new Date().toISOString(),
    backup,
  })
  return { from, to: SCHEMA_VERSION, applied: ran, backup }
}

/**
 * auto-evolve 开关（持久化在用户工作区 workspace/auto-evolve-config.json）
 *   { "enabled": true|false, "updatedAt": "ISO" }
 * 默认关闭；owner 可通过工具 auto_evolve 或主会话随时开关，立即生效、无需重启。
 */
import path from 'node:path'
import { userDir } from './paths.mjs'
import { readJson, writeJson } from './json-store.mjs'

export const AUTO_EVOLVE_CONFIG_FILE = 'workspace/auto-evolve-config.json'

export function autoEvolveConfigFile(dataDir, userId) {
  return path.join(userDir(dataDir, userId), AUTO_EVOLVE_CONFIG_FILE)
}

export function readAutoEvolveToggle(dataDir, userId) {
  const raw = readJson(autoEvolveConfigFile(dataDir, userId), null)
  return { enabled: raw?.enabled === true, updatedAt: raw?.updatedAt || null }
}

export function setAutoEvolveToggle(dataDir, userId, enabled) {
  const cfg = { enabled: !!enabled, updatedAt: new Date().toISOString() }
  writeJson(autoEvolveConfigFile(dataDir, userId), cfg)
  return cfg
}

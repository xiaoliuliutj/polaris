/**
 * 每用户工具设置（data/users/<uid>/app/tools.json，0600）
 *
 * {
 *   enabled: { [toolId]: boolean },   // 用户启停（内置/用户/外接工具通用）
 *   config:  { [toolId]: { key: value } },
 *   secrets: { [toolId]: { key: value } }
 * }
 *
 * 用户工具执行时把 config + secrets 合并成 POLARIS_TOOL_CONFIG 环境变量传给子进程。
 */
import fs from 'node:fs'
import { toolSettingsFile } from './paths.mjs'
import { readJson, writeJson } from './json-store.mjs'

function plainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
}

function normalizeSettings(raw) {
  const data = plainObject(raw)
  return {
    enabled: { ...plainObject(data.enabled) },
    config: { ...plainObject(data.config) },
    secrets: { ...plainObject(data.secrets) },
  }
}

export function readToolSettings(dataDir, userId) {
  if (!dataDir || !userId) return normalizeSettings(null)
  return normalizeSettings(readJson(toolSettingsFile(dataDir, userId), null))
}

export function writeToolSettings(dataDir, userId, settings) {
  const file = toolSettingsFile(dataDir, userId)
  writeJson(file, normalizeSettings(settings))
  try { fs.chmodSync(file, 0o600) } catch {}
  return normalizeSettings(settings)
}

export function isToolEnabled(dataDir, userId, toolId, fallback = true) {
  const data = readToolSettings(dataDir, userId)
  return data.enabled[toolId] !== undefined ? !!data.enabled[toolId] : fallback
}

export function setToolEnabled(dataDir, userId, toolId, enabled) {
  const data = readToolSettings(dataDir, userId)
  data.enabled[toolId] = !!enabled
  writeToolSettings(dataDir, userId, data)
  return data.enabled[toolId]
}

export function getToolConfig(dataDir, userId, toolId) {
  const data = readToolSettings(dataDir, userId)
  return plainObject(data.config[toolId])
}

export function setToolConfig(dataDir, userId, toolId, config = {}) {
  const data = readToolSettings(dataDir, userId)
  data.config[toolId] = { ...plainObject(config) }
  writeToolSettings(dataDir, userId, data)
  return data.config[toolId]
}

export function getToolSecrets(dataDir, userId, toolId) {
  const data = readToolSettings(dataDir, userId)
  return plainObject(data.secrets[toolId])
}

export function setToolSecret(dataDir, userId, toolId, key, value) {
  const data = readToolSettings(dataDir, userId)
  const current = plainObject(data.secrets[toolId])
  current[key] = String(value ?? '')
  data.secrets[toolId] = current
  writeToolSettings(dataDir, userId, data)
  return true
}

export function hasToolSecret(dataDir, userId, toolId, key) {
  const secrets = getToolSecrets(dataDir, userId, toolId)
  return typeof secrets[key] === 'string' && secrets[key].length > 0
}

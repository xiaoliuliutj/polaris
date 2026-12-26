/**
 * 表情库（抽象图 / 表情包收藏）。
 *
 * 每用户独立一份，永久保留（不参与收件箱/截图自动清理）：
 *   data/users/<uid>/stickers/{index.json, sb_*.png}
 * 家庭共享库（所有用户可读）：
 *   data/shared-stickers/{index.json, sb_*.png}
 *
 * 索引条目：{ id, file, caption, scene, prompt, tags, source, sizeBytes, createdAt }
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  stickerDir,
  stickerIndexFile,
  sharedStickerDir,
  sharedStickerIndexFile,
} from './paths.mjs'
import { readJson } from './json-store.mjs'

const MAX_LIBRARY_IMAGES = 500

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function nowId() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  const rand = Math.random().toString(36).slice(2, 6)
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${rand}`
}

function readIndexFile(file) {
  const list = readJson(file, [])
  return Array.isArray(list) ? list : []
}

function writeIndexFile(file, list) {
  ensureDir(path.dirname(file))
  fs.writeFileSync(file, JSON.stringify(list, null, 2), 'utf8')
}

export function saveSticker(dataDir, userId, buffer, meta = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('保存表情失败：图片为空')
  const dir = ensureDir(stickerDir(dataDir, userId))
  const id = nowId()
  const ext = meta.ext || '.png'
  const file = `sb_${id}${ext}`
  fs.writeFileSync(path.join(dir, file), buffer)
  const entry = {
    id,
    file,
    caption: meta.caption || '',
    scene: meta.scene || '',
    prompt: String(meta.prompt || '').slice(0, 500),
    tags: Array.isArray(meta.tags) ? meta.tags.slice(0, 10).map(String) : [],
    source: meta.source || 'generate',
    sizeBytes: buffer.length,
    createdAt: new Date().toISOString(),
  }
  const list = readIndexFile(stickerIndexFile(dataDir, userId))
  list.unshift(entry)
  while (list.length > MAX_LIBRARY_IMAGES) {
    const dropped = list.pop()
    try { fs.unlinkSync(path.join(dir, dropped.file)) } catch {}
  }
  writeIndexFile(stickerIndexFile(dataDir, userId), list)
  return entry
}

function matchesQuery(entry, q) {
  if (!q) return true
  return [entry.caption, entry.scene, entry.prompt, (entry.tags || []).join(' ')]
    .join(' ').toLowerCase().includes(q)
}

export function listStickers(dataDir, userId, { query = '', limit = 20 } = {}) {
  const q = String(query || '').toLowerCase().trim()
  const list = readIndexFile(stickerIndexFile(dataDir, userId)).filter((e) => matchesQuery(e, q))
  return list.slice(0, Math.max(1, Math.min(100, limit)))
}

export function getSticker(dataDir, userId, id) {
  const entry = readIndexFile(stickerIndexFile(dataDir, userId)).find((e) => e.id === id)
  if (!entry) return null
  const absPath = path.join(stickerDir(dataDir, userId), entry.file)
  if (!fs.existsSync(absPath)) return null
  return { ...entry, path: absPath }
}

// ── 家庭共享表情库 ──────────────────────────────────────────────────────────

const PERSONAL_INFO_RE = /(\d{6,}|@[\w.-]+\.\w+|手机|电话|身份证|住址|地址|密码|银行卡)/

export function looksPersonal(text) {
  return PERSONAL_INFO_RE.test(String(text || ''))
}

export function saveSharedSticker(dataDir, buffer, meta = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return { ok: false, reason: '图片为空' }
  const text = [meta.caption, meta.scene, (meta.tags || []).join(' ')].join(' ')
  if (looksPersonal(text)) {
    return { ok: false, reason: '语境/文案疑似包含个人信息，已强制保留为私有' }
  }
  const id = nowId()
  const ext = meta.ext || '.png'
  const fileName = `sb_${id}${ext}`
  const dir = ensureDir(sharedStickerDir(dataDir))
  fs.writeFileSync(path.join(dir, fileName), buffer)
  const entry = {
    id,
    file: fileName,
    caption: meta.caption || '',
    scene: meta.scene || '',
    tags: Array.isArray(meta.tags) ? meta.tags.slice(0, 10).map(String) : [],
    uploadedBy: meta.uploadedBy || '',
    sizeBytes: buffer.length,
    createdAt: new Date().toISOString(),
  }
  const list = readIndexFile(sharedStickerIndexFile(dataDir))
  list.unshift(entry)
  while (list.length > MAX_LIBRARY_IMAGES) {
    const dropped = list.pop()
    try { fs.unlinkSync(path.join(dir, dropped.file)) } catch {}
  }
  writeIndexFile(sharedStickerIndexFile(dataDir), list)
  return { ok: true, entry }
}

export function listSharedStickers(dataDir, { query = '', limit = 20 } = {}) {
  const q = String(query || '').toLowerCase().trim()
  const list = readIndexFile(sharedStickerIndexFile(dataDir)).filter((e) => matchesQuery(e, q))
  return list.slice(0, Math.max(1, Math.min(100, limit)))
}

export function getSharedSticker(dataDir, id) {
  const entry = readIndexFile(sharedStickerIndexFile(dataDir)).find((e) => e.id === id)
  if (!entry) return null
  const absPath = path.join(sharedStickerDir(dataDir), entry.file)
  if (!fs.existsSync(absPath)) return null
  return { ...entry, path: absPath }
}

/** 从共享库移除（仅主人/主会话，或条目的上传者）。 */
export function removeSharedSticker(dataDir, id, userId, role) {
  const list = readIndexFile(sharedStickerIndexFile(dataDir))
  const idx = list.findIndex((e) => e.id === id)
  if (idx === -1) return { ok: false, reason: `共享库中找不到 id=${id}` }
  const entry = list[idx]
  const canRemove = role === 'owner' || role === 'maintainer' || entry.uploadedBy === userId
  if (!canRemove) return { ok: false, reason: '只有主人、主会话或上传者本人可以撤回共享图片' }
  list.splice(idx, 1)
  try { fs.unlinkSync(path.join(sharedStickerDir(dataDir), entry.file)) } catch {}
  writeIndexFile(sharedStickerIndexFile(dataDir), list)
  return { ok: true, entry }
}

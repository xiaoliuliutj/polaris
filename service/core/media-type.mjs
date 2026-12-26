/**
 * 媒体类型识别：文件名扩展名 → MIME，MIME/文件名 → 消息附件 kind（image / video / audio / file）
 *
 * 文件存储（files.mjs）、v1 适配层（v1-http / v1-shared）与对话入站理解（conversation.mjs）
 * 共用同一套判定，避免各处各写一份扩展名表。
 */

const MIME_BY_EXT = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  // 图片
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  // 音频
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.amr': 'audio/amr',
  '.flac': 'audio/flac',
  // 视频
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  // 文档
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}

/** 按文件名扩展名推断 MIME；未知类型回退 application/octet-stream */
export function mimeOfName(name) {
  const s = String(name || '')
  const dot = s.lastIndexOf('.')
  const ext = dot >= 0 ? s.slice(dot).toLowerCase() : ''
  return MIME_BY_EXT[ext] || 'application/octet-stream'
}

/** MIME → 附件 kind */
export function kindOfMime(mime) {
  const m = String(mime || '').toLowerCase()
  if (m.startsWith('image/')) return 'image'
  if (m.startsWith('video/')) return 'video'
  if (m.startsWith('audio/')) return 'audio'
  return 'file'
}

/** MIME 优先、文件名兜底 → 附件 kind（上传时浏览器/手机会给 MIME，缺失或 octet-stream 时靠扩展名） */
export function kindOfFile(mime, name) {
  const fromMime = kindOfMime(mime)
  if (fromMime !== 'file') return fromMime
  return kindOfMime(mimeOfName(name))
}

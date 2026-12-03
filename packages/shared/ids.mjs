import crypto from 'node:crypto'

/** 统一 ID 生成：前缀 + 时间戳 + 随机短串，便于日志阅读。 */
export function newId(prefix = 'id') {
  const t = Date.now().toString(36)
  const r = crypto.randomBytes(6).toString('hex')
  return `${prefix}_${t}${r}`
}

export function newTraceId() {
  return 'trc_' + crypto.randomBytes(8).toString('hex')
}

export function shortHash(text, len = 12) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, len)
}

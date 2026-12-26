/**
 * 外接工具配置模板：把 {{args.x}} / {{config.x}} 替换成实际值。
 *
 * - 整个字符串恰好是一个占位符时，保留原始类型（数字/布尔/对象），方便拼 JSON body。
 * - 嵌在文本中时转成字符串；找不到的变量替换为空字符串。
 */
const WHOLE_RE = /^\s*\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}\s*$/
const INLINE_RE = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g

function lookup(path, vars) {
  const parts = String(path).split('.')
  let cur = vars
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined
    cur = cur[part]
  }
  return cur
}

export function resolveTemplateValue(value, vars) {
  if (typeof value === 'string') {
    const whole = WHOLE_RE.exec(value)
    if (whole) return lookup(whole[1], vars)
    return value.replace(INLINE_RE, (_m, path) => {
      const found = lookup(path, vars)
      if (found === undefined || found === null) return ''
      return typeof found === 'object' ? JSON.stringify(found) : String(found)
    })
  }
  if (Array.isArray(value)) return value.map((item) => resolveTemplateValue(item, vars))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = resolveTemplateValue(item, vars)
    return out
  }
  return value
}

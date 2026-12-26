/**
 * http provider：把外接 REST API 包成工具。
 *
 * impl:
 *   - url: 必填，支持 {{config.xxx}} / {{args.xxx}} 占位符
 *   - method: 默认 GET
 *   - headers / query: 对象，值支持占位符
 *   - body: 非 GET 时可选；不给就发送整个 args 作为 JSON
 *   - timeoutMs: 默认 30000
 * GET/DELETE/HEAD 时，没写进 impl.query 的普通标量参数自动拼到查询串。
 */
import { resolveTemplateValue } from '../tool-template.mjs'

export const type = 'http'

const SCALAR = new Set(['string', 'number', 'boolean'])

export async function execute(def, args, ctx = {}) {
  const impl = def.impl || {}
  if (!impl.url) throw new Error('HTTP 外接工具缺少 impl.url')
  const input = args || {}
  const vars = { args: input, config: def.config && typeof def.config === 'object' ? def.config : {} }
  const renderedUrl = resolveTemplateValue(impl.url, vars)
  let url
  try { url = new URL(String(renderedUrl)) } catch { throw new Error(`URL 不合法：${renderedUrl}`) }
  const method = String(impl.method || 'GET').toUpperCase()
  const headers = resolveTemplateValue(impl.headers || {}, vars)
  for (const [key, value] of Object.entries(resolveTemplateValue(impl.query || {}, vars))) {
    if (value === undefined || value === null) continue
    url.searchParams.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value))
  }

  let body
  if (method === 'GET' || method === 'HEAD' || method === 'DELETE') {
    const explicitQuery = impl.query && typeof impl.query === 'object' ? impl.query : {}
    for (const [key, value] of Object.entries(input)) {
      if (key === 'device' || key in explicitQuery) continue
      if (value === undefined || value === null || !SCALAR.has(typeof value)) continue
      url.searchParams.set(key, String(value))
    }
  } else {
    const payload = impl.body !== undefined ? resolveTemplateValue(impl.body, vars) : input
    if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json'
    }
    body = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {})
  }

  const timeoutMs = Number(impl.timeoutMs) || Number(ctx.timeoutMs) || 30000
  let res
  try {
    res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    throw new Error(`HTTP 请求失败：${err?.message || err}`)
  }
  const text = await res.text()
  let data = text
  if (text) {
    try { data = JSON.parse(text) } catch {}
  } else {
    data = null
  }
  if (!res.ok) {
    const snippet = typeof data === 'string' ? data : JSON.stringify(data)
    throw new Error(`HTTP ${res.status}：${String(snippet || '').slice(0, 300)}`)
  }
  return { status: res.status, data }
}

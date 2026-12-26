/**
 * Word (.docx) 解析：mammoth → 纯文本或 Markdown。
 */
import mammoth from 'mammoth'

export async function readDocxBuffer(buffer, { format = 'text' } = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('文件为空')
  const result = format === 'markdown'
    ? await mammoth.convertToMarkdown({ buffer })
    : await mammoth.extractRawText({ buffer })
  const text = String(result.value || '').trim()
  const warnings = (result.messages || [])
    .filter((m) => m && m.type === 'warning')
    .map((m) => m.message)
  let output = text || '（文档内容为空）'
  if (warnings.length > 0) output += `\n\n---\n⚠️ 解析警告：\n${warnings.join('\n')}`
  return output
}

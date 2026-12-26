/**
 * 文件生成器注册表（复用 Jarvis 的 file-writers 设计）。
 *
 * 每种格式对应一个 writer：{ id, extensions: ['.docx'], build(model) → Promise<Buffer> }
 *   - 文档型（txt / md / docx / pdf）：{ title?, content?, blocks? }
 *   - 表格型（xlsx）：{ sheets: [{ name?, rows: [[...]] }] }
 * 扩展新格式：新建 writer 模块并加入 BUILTIN_WRITERS。
 */
import txtWriter from './txt.mjs'
import mdWriter from './md.mjs'
import docxWriter from './docx.mjs'
import xlsxWriter from './xlsx.mjs'
import pdfWriter from './pdf.mjs'

const writers = [txtWriter, mdWriter, docxWriter, xlsxWriter, pdfWriter]

export function getWriter(formatOrExt) {
  const key = String(formatOrExt || '').toLowerCase().replace(/^\./, '')
  return writers.find((w) => w.id === key || w.extensions.includes(`.${key}`)) || null
}

export function listWriterFormats() {
  return writers.map((w) => ({ id: w.id, extensions: [...w.extensions] }))
}

/** 根据格式生成文件 Buffer。 */
export async function buildFileBuffer(format, model = {}) {
  const writer = getWriter(format)
  if (!writer) throw new Error(`不支持的格式：${format}（支持：${listWriterFormats().map((w) => w.id).join(', ')}）`)
  const buffer = await writer.build(model)
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error(`生成 ${format} 失败：输出为空`)
  return { buffer, extension: writer.extensions[0] }
}

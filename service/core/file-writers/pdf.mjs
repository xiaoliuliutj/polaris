/**
 * PDF 生成器：pdfkit。中文需要嵌入系统字体：
 *   1. 环境变量 POLARIS_PDF_FONT 指定的字体文件
 *   2. Linux 常见 CJK 字体（Noto Sans CJK / 文泉驿）
 *   3. Windows 常见中文字体（黑体 / 雅黑 / 宋体）
 * 都没有时仅对不含中日韩文字的内容退回内置 Helvetica。
 */
import fs from 'node:fs'
import PDFDocument from 'pdfkit'
import { normRows } from './render.mjs'

const FONT_CANDIDATES = [
  process.env.POLARIS_PDF_FONT || '',
  '/opt/polaris/fonts/NotoSansCJKsc-Regular.otf',
  '/opt/polaris/fonts/NotoSansSC-Regular.otf',
  '/usr/share/fonts/google-noto-cjk/NotoSansCJKsc-Regular.otf',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/wqy-microhei/wqy-microhei.ttc',
  '/usr/share/fonts/wqy-zenhei/wqy-zenhei.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
  'C:/Windows/Fonts/simhei.ttf',
  'C:/Windows/Fonts/msyh.ttc',
  'C:/Windows/Fonts/simsun.ttc',
].filter(Boolean)

const TTC_FAMILIES = [
  process.env.POLARIS_PDF_FONT_FAMILY || '',
  'Noto Sans CJK SC',
  'Noto Sans CJK JP',
  'WenQuanYi Micro Hei',
  'WenQuanYi Zen Hei',
  'Microsoft YaHei',
  'SimSun',
].filter(Boolean)

export function pickFont(doc, content, candidates = FONT_CANDIDATES) {
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue
    const families = file.toLowerCase().endsWith('.ttc') ? TTC_FAMILIES : ['']
    for (const family of families) {
      try {
        doc.registerFont('cjk', file, family || undefined)
        return 'cjk'
      } catch {}
    }
  }
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(JSON.stringify(content ?? ''))) {
    throw new Error('生成包含中日韩文字的 PDF 需要可用的中文字体；请安装 CJK 字体或设置 POLARIS_PDF_FONT')
  }
  return 'Helvetica'
}

export default {
  id: 'pdf',
  extensions: ['.pdf'],
  async build({ title, blocks = [], content }) {
    const doc = new PDFDocument({ size: 'A4', margin: 50 })
    const chunks = []
    doc.on('data', (c) => chunks.push(c))
    const finished = new Promise((resolve, reject) => {
      doc.on('end', resolve)
      doc.on('error', reject)
    })

    doc.font(pickFont(doc, { title, blocks, content }))

    if (title) {
      doc.fontSize(20).text(String(title), { align: 'center' })
      doc.moveDown()
    }

    const renderBlock = (b) => {
      if (!b) return
      if (b.type === 'heading') {
        const size = Number(b.level) === 1 ? 16 : Number(b.level) === 3 ? 13 : 14.5
        doc.moveDown(0.6).fontSize(size).text(String(b.text || ''))
        doc.moveDown(0.3)
      } else if (b.type === 'paragraph') {
        doc.fontSize(11.5).text(String(b.text || ''), { lineGap: 3 })
        doc.moveDown(0.4)
      } else if (b.type === 'list') {
        ;(b.items || []).forEach((it, i) => {
          doc.fontSize(11.5).text(`${b.ordered ? `${i + 1}.` : '•'} ${it}`, { indent: 12, lineGap: 2 })
        })
        doc.moveDown(0.4)
      } else if (b.type === 'table') {
        const rows = normRows(b.rows)
        const header = Array.isArray(b.header) ? b.header.map(String) : []
        const all = header.length ? [header, ...rows] : rows
        const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right
        const colCount = Math.max(1, ...all.map((r) => r.length))
        const colWidth = pageWidth / colCount
        for (const r of all) {
          const y = doc.y
          let x = doc.page.margins.left
          for (let c = 0; c < colCount; c++) {
            doc.fontSize(10).text(String(r[c] ?? ''), x, y, { width: colWidth - 6, continued: false })
            x += colWidth
          }
          doc.y = Math.max(doc.y, y + 16)
          if (doc.y > doc.page.height - doc.page.margins.bottom - 20) doc.addPage()
        }
        doc.moveDown(0.6)
      } else if (b.type === 'code') {
        doc.fontSize(10).text(String(b.text || ''), { lineGap: 2 })
        doc.moveDown(0.4)
      }
    }

    if (content != null && content !== '') {
      doc.fontSize(11.5).text(String(content), { lineGap: 3 })
    } else {
      for (const b of blocks) renderBlock(b)
    }

    doc.end()
    await finished
    return Buffer.concat(chunks)
  },
}

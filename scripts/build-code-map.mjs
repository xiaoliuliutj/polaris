/**
 * 聚合 docs/code-map/<topic>.md 分片 → docs/CODE-MAP.md（生成物，不手编）。
 * 用法：node scripts/build-code-map.mjs [--check]
 *   --check：只校验生成物是否最新（不一致退出码 1），不写文件
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FRAG_DIR = path.join(ROOT, 'docs', 'code-map')
const OUT = path.join(ROOT, 'docs', 'CODE-MAP.md')

export function buildCodeMap() {
  const fragments = fs.existsSync(FRAG_DIR)
    ? fs.readdirSync(FRAG_DIR).filter((n) => n.endsWith('.md') && n.toLowerCase() !== 'readme.md').sort()
    : []
  const parts = [
    '# CODE-MAP（代码地图）',
    '',
    '> 本文件由 `node scripts/build-code-map.mjs` 从 `docs/code-map/*.md` 分片自动聚合生成，请勿手改。',
    '> 功能组只维护自己 topic 的分片（`docs/code-map/<topic>.md`）；聚合冲突由生成器解决。',
    '',
  ]
  if (!fragments.length) {
    parts.push('（暂无分片；在 `docs/code-map/` 下按 topic 新增 `<topic>.md` 后重新生成。）', '')
  }
  for (const name of fragments) {
    const topic = name.replace(/\.md$/, '')
    const body = fs.readFileSync(path.join(FRAG_DIR, name), 'utf8').trim()
    parts.push(`## ${topic}`, '', body, '')
  }
  return parts.join('\n').trimEnd() + '\n'
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const next = buildCodeMap()
  if (process.argv.includes('--check')) {
    const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : ''
    if (cur !== next) { console.error('docs/CODE-MAP.md 不是最新，请运行 node scripts/build-code-map.mjs'); process.exit(1) }
    console.log('CODE-MAP 已是最新')
  } else {
    fs.writeFileSync(OUT, next, 'utf8')
    console.log('已生成 docs/CODE-MAP.md')
  }
}

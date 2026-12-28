/**
 * 解压压缩文件（7zip-min / 7zip-bin：支持 zip / rar / 7z / tar.gz 等）。
 */
import fs from 'node:fs'
import path from 'node:path'
import sevenZip from '7zip-min'

function countFiles(dir) {
  let count = 0
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name)
    let stat
    // Treat archive-provided symlinks as leaf entries. Following them could
    // traverse outside the extraction directory or recurse back to an ancestor.
    try { stat = fs.lstatSync(full) } catch { continue }
    if (stat.isDirectory()) count += countFiles(full)
    else count += 1
  }
  return count
}

export async function unzipArchive({ archivePath, targetDir } = {}) {
  if (!archivePath || !fs.existsSync(archivePath)) throw new Error(`文件不存在：${archivePath || '（空）'}`)
  if (!targetDir) throw new Error('缺少目标解压目录')
  fs.mkdirSync(targetDir, { recursive: true })
  await new Promise((resolve, reject) => {
    sevenZip.unpack(archivePath, targetDir, (err) => (err ? reject(err) : resolve()))
  })
  const count = countFiles(targetDir)
  const ext = path.extname(archivePath).toLowerCase() || path.basename(archivePath)
  return { count, targetDir, ext }
}

/**
 * 天权 Android App 安装包发布（供 App 更新与 android.app.update 工具使用）
 *
 * 发布目录：<dataDir>/app-release/
 *   latest.json   { version, versionCode, fileName, sha256, size, publishedAt }
 *   <fileName>    最新 APK
 * 发布命令：node scripts/publish-app.mjs <apk 路径>（默认读取 build.gradle.kts 里的版本号）
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const APP_RELEASE_DIR_NAME = 'app-release'
export const APP_DOWNLOAD_PATH = '/api/v1/app/download'

export function appReleaseDir(dataDir) {
  return path.join(dataDir, APP_RELEASE_DIR_NAME)
}

function latestFile(dataDir) {
  return path.join(appReleaseDir(dataDir), 'latest.json')
}

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/** 当前已发布的 App 版本信息；没有发布（或文件缺失）返回 null */
export function readAppRelease(dataDir) {
  let latest = null
  try { latest = JSON.parse(fs.readFileSync(latestFile(dataDir), 'utf8')) } catch {}
  if (!latest || !latest.fileName || !latest.version) return null
  const fileName = path.basename(String(latest.fileName))
  const filePath = path.join(appReleaseDir(dataDir), fileName)
  if (!fs.existsSync(filePath)) return null
  const stat = fs.statSync(filePath)
  return {
    version: String(latest.version),
    versionCode: Number(latest.versionCode) || 0,
    fileName,
    sha256: String(latest.sha256 || ''),
    size: Number(latest.size) || stat.size,
    publishedAt: latest.publishedAt || null,
    filePath,
    url: APP_DOWNLOAD_PATH,
  }
}

/** 发布新版本：复制 APK 到发布目录，计算 sha256 并写 latest.json，清理旧 APK */
export function publishAppRelease(dataDir, { apkPath, version, versionCode = 0, publishedAt = new Date().toISOString() } = {}) {
  if (!apkPath || !fs.existsSync(apkPath)) throw new Error(`APK 文件不存在：${apkPath}`)
  const ver = String(version || '').trim()
  if (!/^\d+\.\d+\.\d+$/.test(ver)) throw new Error('version 格式应为 x.y.z')
  const dir = appReleaseDir(dataDir)
  fs.mkdirSync(dir, { recursive: true })
  const fileName = `Polaris-Tianquan-${ver}.apk`
  const target = path.join(dir, fileName)
  if (path.resolve(apkPath) !== path.resolve(target)) fs.copyFileSync(apkPath, target)
  const sha256 = sha256File(target)
  const size = fs.statSync(target).size
  const latest = { version: ver, versionCode: Number(versionCode) || 0, fileName, sha256, size, publishedAt }
  fs.writeFileSync(latestFile(dataDir), JSON.stringify(latest, null, 2), 'utf8')
  for (const name of fs.readdirSync(dir)) {
    if (name === fileName || name === 'latest.json') continue
    if (name.toLowerCase().endsWith('.apk')) {
      try { fs.unlinkSync(path.join(dir, name)) } catch {}
    }
  }
  return { ...latest, url: APP_DOWNLOAD_PATH }
}

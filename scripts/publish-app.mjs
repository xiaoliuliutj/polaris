/**
 * 发布天权 Android APK 到北极星服务端（供 App 更新与 android.app.update 工具使用）
 *
 * 用法：
 *   node scripts/publish-app.mjs                          # 默认用构建产物 app-debug.apk，版本号读 build.gradle.kts
 *   node scripts/publish-app.mjs <apk 路径> [--version x.y.z] [--versionCode N] [--data <dataDir>]
 *
 * 发布后：GET /api/v1/app/version 返回版本 / sha256 / 大小 / 下载地址；GET /api/v1/app/download 下载 APK。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../packages/shared/config.mjs'
import { publishAppRelease } from '../service/core/app-release.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
function takeFlag(name) {
  const index = args.indexOf(name)
  if (index < 0) return ''
  const value = args[index + 1] || ''
  args.splice(index, 2)
  return value
}

const dataFlag = takeFlag('--data')
const versionFlag = takeFlag('--version')
const versionCodeFlag = takeFlag('--versionCode')
const apkPath = args[0]
  ? path.resolve(args[0])
  : path.join(ROOT, 'packages', 'tianquan', 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk')

function gradleVersion() {
  try {
    const text = fs.readFileSync(path.join(ROOT, 'packages', 'tianquan', 'android', 'app', 'build.gradle.kts'), 'utf8')
    const name = /versionName\s*=\s*"([^"]+)"/.exec(text)?.[1] || ''
    const code = Number(/versionCode\s*=\s*(\d+)/.exec(text)?.[1] || 0)
    return { name, code }
  } catch {
    return { name: '', code: 0 }
  }
}

const config = loadConfig(ROOT)
const dataDir = dataFlag ? path.resolve(dataFlag) : config._dataDir
const gradle = gradleVersion()
const version = versionFlag || gradle.name
const versionCode = Number(versionCodeFlag || gradle.code || 0)
if (!version) {
  console.error('无法确定版本号，请传 --version x.y.z')
  process.exit(1)
}

const release = publishAppRelease(dataDir, { apkPath, version, versionCode })
console.log(`已发布天权 App ${release.version}（versionCode ${release.versionCode}）`)
console.log(`  APK：${release.fileName}（${release.size} 字节）`)
console.log(`  sha256：${release.sha256}`)
console.log(`  下载地址：${release.url}`)

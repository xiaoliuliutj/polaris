/**
 * App 更新发布冒烟（秒级，不启动服务、不请求网络）：
 *   - app-release：发布 / 读取 / sha256 / 清理旧 APK
 *   - ToolRegistry android.app.update：把已发布版本信息带给设备调用，未发布时明确报错
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { publishAppRelease, readAppRelease, sha256File } from '../service/core/app-release.mjs'
import { ToolRegistry } from '../service/core/tools.mjs'

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-apprel-'))
try {
  const dataDir = path.join(tmp, 'data')
  check('未发布时 readAppRelease 为 null', readAppRelease(dataDir) === null)

  const fakeApk = path.join(tmp, 'fake.apk')
  fs.writeFileSync(fakeApk, Buffer.from('fake-apk-bytes-v1'))
  const rel = publishAppRelease(dataDir, { apkPath: fakeApk, version: '9.9.9', versionCode: 999 })
  const expectedSha = crypto.createHash('sha256').update(fs.readFileSync(fakeApk)).digest('hex')
  check('发布返回版本 / sha256 / 大小 / 下载地址', rel.version === '9.9.9' && rel.versionCode === 999 && rel.sha256 === expectedSha && rel.size === fs.statSync(fakeApk).size && rel.url === '/api/v1/app/download', JSON.stringify(rel))
  const read = readAppRelease(dataDir)
  check('读取已发布版本', read?.version === '9.9.9' && read.sha256 === expectedSha && fs.existsSync(read.filePath) && sha256File(read.filePath) === expectedSha)

  const fakeApk2 = path.join(tmp, 'fake2.apk')
  fs.writeFileSync(fakeApk2, Buffer.from('fake-apk-bytes-v2-new'))
  publishAppRelease(dataDir, { apkPath: fakeApk2, version: '9.9.10', versionCode: 1000 })
  const dirFiles = fs.readdirSync(path.join(dataDir, 'app-release'))
  check('发布新版本后清理旧 APK', dirFiles.includes('Polaris-Tianquan-9.9.10.apk') && !dirFiles.includes('Polaris-Tianquan-9.9.9.apk') && readAppRelease(dataDir)?.version === '9.9.10', JSON.stringify(dirFiles))

  let badVer = false
  try { publishAppRelease(dataDir, { apkPath: fakeApk, version: 'v1' }) } catch { badVer = true }
  check('非法版本号报错', badVer)

  // ---- ToolRegistry android.app.update ----
  const calls = []
  const devices = {
    call: async (userId, name, args, opts) => {
      calls.push({ userId, name, args, opts })
      return { ok: true, data: { status: 'install_started' } }
    },
    list: () => [],
    snapshot: () => [],
  }
  const config = { _dataDir: dataDir, limits: { execTimeoutMs: 1800000 }, agent: {}, scheduler: {}, storage: {} }
  const tools = new ToolRegistry({ devices, memory: {}, files: {}, config })
  check('工具列表包含 android.app.update', tools.schemas().some((t) => t.name === 'android.app.update'))
  const res = await tools.execute('android.app.update', {}, { userId: 'u1', role: 'owner' })
  const call = calls[0] || {}
  check('android.app.update 自动带服务端发布信息并路由到设备', res.ok === true && call.name === 'android.app.update' && call.args?.url === '/api/v1/app/download' && call.args?.sha256 && call.args?.version === '9.9.10' && call.opts?.timeoutMs === 180000, JSON.stringify(call))

  const emptyDir = path.join(tmp, 'empty-data')
  const toolsEmpty = new ToolRegistry({ devices, memory: {}, files: {}, config: { ...config, _dataDir: emptyDir } })
  let emptyErr = ''
  try { await toolsEmpty.execute('android.app.update', {}, { userId: 'u1' }) } catch (err) { emptyErr = err.message }
  check('未发布版本时工具明确报错', /还没有发布 App 新版本/.test(emptyErr), emptyErr)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1

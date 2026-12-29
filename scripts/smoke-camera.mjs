import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'

const prefix = 'polaris_camera_'
const temp = os.tmpdir()

function currentTempFiles() {
  return new Set(fs.readdirSync(temp).filter((name) => name.startsWith(prefix)))
}

function assertTempFilesClean(before) {
  const remaining = fs.readdirSync(temp).filter((name) => name.startsWith(prefix) && !before.has(name))
  if (remaining.length) throw new Error(`拍摄临时文件未清理：${remaining.join(', ')}`)
}

function fakeJpeg(width, height) {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08,
    height >> 8, height & 0xff, width >> 8, width & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
    0xff, 0xd9,
  ])
}

async function runSimulatedSmoke() {
  let mode = 'success'
  const calls = []
  childProcess.execFileSync = (bin, args) => {
    const out = args.at(-1)
    const requested1080p = args.includes('1920x1080')
    calls.push({ bin, args: [...args] })
    if (mode === 'fallback' && requested1080p) {
      fs.writeFileSync(out, fakeJpeg(1920, 1080))
      const err = new Error('video size is not supported')
      err.stderr = 'Could not set video options'
      throw err
    }
    if (mode !== 'success' && mode !== 'fallback') {
      fs.writeFileSync(out, fakeJpeg(640, 480))
      const errors = {
        missing: { detail: 'Could not find video device with name "Missing Camera"' },
        occupied: { detail: 'Device or resource busy' },
        permission: { detail: 'Access is denied' },
        ffmpeg: { detail: 'spawnSync E:\\Jarvis\\tools\\ffmpeg\\bin\\ffmpeg.exe ENOENT', code: 'ENOENT', syscall: 'spawnSync E:\\Jarvis\\tools\\ffmpeg\\bin\\ffmpeg.exe' },
      }
      const spec = errors[mode]
      const err = new Error(spec.detail)
      err.stderr = spec.detail
      err.code = spec.code
      err.syscall = spec.syscall
      throw err
    }
    fs.writeFileSync(out, fakeJpeg(mode === 'fallback' ? 1280 : 1920, mode === 'fallback' ? 720 : 1080))
    return Buffer.alloc(0)
  }
  syncBuiltinESMExports()
  const { camera } = await import('../packages/tianji/desktop.mjs')

  let before = currentTempFiles()
  const result = camera({ cameraName: '1080P USB Camera', fileName: 'simulated.jpg' })
  if (result.mime !== 'image/jpeg' || result.fileName !== 'simulated.jpg' || result.width !== 1920 || result.height !== 1080) {
    throw new Error(`camera 模拟成功结果错误：${JSON.stringify(result)}`)
  }
  if (result.sendToUser !== true || Buffer.from(result.imageBase64, 'base64').subarray(0, 2).toString('hex') !== 'ffd8') {
    throw new Error('camera 模拟成功契约错误')
  }
  if (calls[0].bin !== 'E:\\Jarvis\\tools\\ffmpeg\\bin\\ffmpeg.exe' || !calls[0].args.includes('-frames:v') || !calls[0].args.includes('1') || !calls[0].args.includes('1920x1080')) {
    throw new Error('camera 未使用指定 ffmpeg、单帧和 1920x1080 参数')
  }
  assertTempFilesClean(before)

  mode = 'fallback'
  calls.length = 0
  before = currentTempFiles()
  const fallback = camera({ cameraName: 'Low Resolution Camera' })
  if (fallback.width !== 1280 || fallback.height !== 720 || calls.length !== 2 || calls[1].args.includes('1920x1080')) {
    throw new Error(`camera 分辨率回退错误：${JSON.stringify({ result: fallback, calls })}`)
  }
  assertTempFilesClean(before)

  const expectedErrors = {
    missing: /设备不存在或无法访问/,
    occupied: /占用或无法启动/,
    permission: /权限失败/,
    ffmpeg: /ffmpeg 不可用/,
  }
  for (const [errorMode, pattern] of Object.entries(expectedErrors)) {
    mode = errorMode
    before = currentTempFiles()
    let message = ''
    try { camera({ cameraName: `simulated-${errorMode}` }) } catch (err) { message = String(err.message || err) }
    if (!pattern.test(message)) throw new Error(`${errorMode} 错误分类不正确：${message}`)
    assertTempFilesClean(before)
  }
  console.log('camera simulated smoke 通过：参数、分辨率回退、错误分类和成功/失败临时文件清理均通过')
}

async function runRealSmoke() {
  if (process.platform !== 'win32') throw new Error('smoke-camera 需要在 Windows 天玑 PC 上运行')
  const { camera } = await import('../packages/tianji/desktop.mjs')
  const before = currentTempFiles()
  const result = camera({ cameraName: process.argv[2] || '1080P USB Camera' })
  const bytes = Buffer.from(result.imageBase64, 'base64')
  if (result.mime !== 'image/jpeg' || !result.fileName.endsWith('.jpg')) throw new Error('camera 返回的 MIME 或文件扩展名错误')
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('camera 返回内容不是有效 JPEG')
  if (!result.width || !result.height) throw new Error('camera 未返回可识别的图片宽高')
  assertTempFilesClean(before)
  console.log(`camera smoke 通过：${result.width}x${result.height} JPEG，${result.fileName}；临时文件已清理`)
}

if (process.argv.includes('--simulated')) await runSimulatedSmoke()
else await runRealSmoke()

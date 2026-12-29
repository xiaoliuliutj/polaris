import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { camera } from '../packages/tianji/desktop.mjs'

if (process.platform !== 'win32') throw new Error('smoke-camera 需要在 Windows 天玑 PC 上运行')

const prefix = 'polaris_camera_'
const temp = os.tmpdir()
const before = new Set(fs.readdirSync(temp).filter((name) => name.startsWith(prefix)))
const result = camera({ cameraName: process.argv[2] || '1080P USB Camera' })
const bytes = Buffer.from(result.imageBase64, 'base64')
if (result.mime !== 'image/jpeg' || !result.fileName.endsWith('.jpg')) throw new Error('camera 返回的 MIME 或文件扩展名错误')
if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('camera 返回内容不是有效 JPEG')
if (!result.width || !result.height) throw new Error('camera 未返回可识别的图片宽高')
const remaining = fs.readdirSync(temp).filter((name) => name.startsWith(prefix) && !before.has(name))
if (remaining.length) throw new Error(`拍摄临时文件未清理：${remaining.join(', ')}`)
console.log(`camera smoke 通过：${result.width}x${result.height} JPEG，${result.fileName}；临时文件已清理`)

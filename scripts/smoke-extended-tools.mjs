/**
 * 批次 3 冒烟（不启动服务）：扩展系统工具
 *   天气 / 日历节日 / 高德 / 笔记 / file_builder（txt·md·docx·xlsx·pdf）/ read_word / unzip_file
 *   / abstract_image + 表情库 / image_understand / video_understand / email 配置
 *   / 天玑桌面设备工具（screenshot·camera·mouse·keyboard·input_session·browser_control）权限与媒体回传
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ToolRegistry } from '../service/core/tools.mjs'
import { FileStore } from '../service/core/files.mjs'
import { queryWeather } from '../service/core/weather.mjs'
import { queryCnCalendar, queryFestival } from '../service/core/calendar.mjs'
import { handleAmap } from '../service/core/amap.mjs'
import { readDocxBuffer } from '../service/core/word-reader.mjs'
import { listCatalog, getCatalogTool, updateCatalogTool } from '../service/core/tool-catalog.mjs'
import { listStickers, listSharedStickers } from '../service/core/sticker-library.mjs'
import { readToolSettings } from '../service/core/tool-settings.mjs'
import { resolveEmailConfig } from '../service/core/email.mjs'
import { videoUnderstandingAvailable } from '../service/core/video-understanding.mjs'
import { unzipArchive } from '../service/core/unzip.mjs'
import { TIANJI_CAPS } from '../packages/tianji/tools.mjs'
import { parseCombo } from '../packages/tianji/win32-input.mjs'
import { pickFont } from '../service/core/file-writers/pdf.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-exttools-'))
const dataDir = path.join(tmp, 'data')

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}
async function rejects(fn, pattern) {
  try { await fn(); return false } catch (err) { return pattern ? pattern.test(String(err?.message || err)) : true }
}

// ── 本地假多模态服务（图片理解 / 图片生成 / 视频理解） ─────────────────────────
const mmRequests = []
const fakeImage = Buffer.from('fake-png-bytes-1234567890')
let mmBase = ''
const mmServer = http.createServer((req, res) => {
  const url = req.url || ''
  if (req.method === 'GET' && url === '/gen.png') {
    res.writeHead(200, { 'content-type': 'image/png' })
    res.end(fakeImage)
    return
  }
  if (req.method === 'POST' && url === '/compatible-mode/v1/chat/completions') {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let json = {}
      try { json = JSON.parse(body || '{}') } catch {}
      mmRequests.push({ kind: 'understand', json })
      const content = json.messages?.[0]?.content || []
      const imageParts = Array.isArray(content) ? content.filter((p) => p.type === 'image_url').length : 0
      const userText = Array.isArray(content) ? content.filter((p) => p.type === 'text').map((p) => p.text).join(' ') : ''
      const text = imageParts > 1
        ? `视频分析：共${imageParts}帧，包含提问「${userText.slice(-30)}」`
        : `这是一只测试猫（提问：${userText.slice(0, 20)}）`
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ model: json.model, choices: [{ message: { content: text } }] }))
    })
    return
  }
  if (req.method === 'POST' && url === '/api/v1/services/aigc/multimodal-generation/generation') {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let json = {}
      try { json = JSON.parse(body || '{}') } catch {}
      mmRequests.push({ kind: 'generate', json })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ output: { choices: [{ message: { content: [{ image: `${mmBase}/gen.png` }] } }] } }))
    })
    return
  }
  res.writeHead(404).end()
})
await new Promise((resolve) => mmServer.listen(0, '127.0.0.1', resolve))
mmBase = `http://127.0.0.1:${mmServer.address().port}`

process.env.POLARIS_TEST_MM_KEY = 'smoke-mm-key'

const deviceCalls = []
const devices = {
  list: () => [],
  call: async (userId, tool, args, options) => {
    deviceCalls.push({ userId, tool, args, options })
    if (tool === 'screenshot' || tool === 'browser_control') {
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
      return { width: 1, height: 1, sizeBytes: png.length, fileName: 'shot.png', mime: 'image/png', imageBase64: png.toString('base64'), sendToUser: true }
    }
    if (tool === 'camera') {
      const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
      return { width: 1920, height: 1080, fileName: args.fileName || 'camera.jpg', mime: 'image/jpeg', imageBase64: jpg.toString('base64'), sendToUser: args.sendToUser !== false }
    }
    return { ok: true, tool, args }
  },
}
const files = new FileStore(dataDir, { maxUploadMb: 50 })
const memory = { add: () => ({}), list: () => [] }
const config = {
  scheduler: { timezone: 'Asia/Shanghai' },
  limits: { execTimeoutMs: 60000 },
  _dataDir: dataDir,
  multimodal: {
    imageUnderstanding: { provider: 'aliyun', baseUrl: mmBase, model: 'qwen-vl-smoke', apiKeyEnv: 'POLARIS_TEST_MM_KEY' },
    videoUnderstanding: { provider: 'aliyun', baseUrl: mmBase, model: 'qwen-vl-smoke', apiKeyEnv: 'POLARIS_TEST_MM_KEY' },
    imageGeneration: { provider: 'aliyun', baseUrl: mmBase, model: 'qwen-image-smoke', apiKeyEnv: 'POLARIS_TEST_MM_KEY' },
  },
}

let registry = null
try {
  registry = new ToolRegistry({ devices, memory, files, config, dataDir })
  const ownerCtx = { userId: 'u1', role: 'owner', media: [] }
  const userCtx = { userId: 'u2', role: 'user', media: [] }
  const schemaNames = (ctx) => registry.schemas({ userId: ctx.userId, role: ctx.role }).map((t) => t.name)

  // ── 天气（注入 fetch）──────────────────────────────────────────────────────
  const weatherText = await queryWeather({
    location: '北京',
    days: 2,
    fetchImpl: async (u) => {
      const url = String(u)
      if (url.includes('geocoding-api.open-meteo.com')) {
        return { ok: true, json: async () => ({ results: [{ name: '北京市', admin1: '北京市', country: '中国', latitude: 39.9, longitude: 116.4, timezone: 'Asia/Shanghai' }] }) }
      }
      return {
        ok: true,
        json: async () => ({
          current: { temperature_2m: 3.2, apparent_temperature: 0.5, relative_humidity_2m: 40, precipitation: 0, cloud_cover: 20, weather_code: 1, wind_speed_10m: 12, wind_direction_10m: 315, visibility: 15000, surface_pressure: 1020 },
          daily: {
            time: ['2026-12-26', '2026-12-27'],
            temperature_2m_max: [5, 7],
            temperature_2m_min: [-3, -1],
            sunrise: ['2026-12-26T07:33', '2026-12-27T07:33'],
            sunset: ['2026-12-26T16:58', '2026-12-27T16:59'],
            precipitation_probability_max: [0, 20],
            weather_code: [1, 3],
          },
        }),
      }
    },
  })
  check('weather_query 输出实时天气与预报', /北京市.*中国.*实时天气/.test(weatherText) && /当前气温：3\.2°C/.test(weatherText) && /未来预报/.test(weatherText) && /2026-12-27.*阴天/.test(weatherText), weatherText.slice(0, 200))

  // ── 日历 / 节日 ──────────────────────────────────────────────────────────────
  const cnFetch = async () => ({
    ok: true,
    json: async () => ({
      days: [
        { date: '2026-10-01', name: '国庆节', isOffDay: true },
        { date: '2026-10-10', name: '国庆节', isOffDay: false },
      ],
    }),
  })
  const calHoliday = await queryCnCalendar({ date: '2026-10-01', fetchImpl: cnFetch })
  const calMakeup = await queryCnCalendar({ date: '2026-10-10', fetchImpl: cnFetch })
  const calWeekend = await queryCnCalendar({ date: '2026-11-01', fetchImpl: cnFetch })
  const calOffline = await queryCnCalendar({ date: '2026-12-26', fetchImpl: async () => { throw new Error('offline') } })
  check('cn_calendar 法定假日 / 调休 / 普通周末', calHoliday.dayType === 'holiday' && calHoliday.isWorkday === false
    && calMakeup.dayType === 'makeup_workday' && calMakeup.isMakeupWork === true
    && calWeekend.dayType === 'normal_weekend', JSON.stringify({ calHoliday, calMakeup, calWeekend }))
  check('cn_calendar 离线降级按周末判断', calOffline.dayType === 'normal_weekend' && /离线判断/.test(calOffline.summary) && !!calOffline.warning)
  const fest = await queryFestival({ date: '2026-02-14', fetchImpl: async () => ({ ok: true, json: async () => [] }) })
  const festCn = await queryFestival({
    date: '2026-10-01',
    fetchImpl: async (u) => (String(u).includes('/CN') ? { ok: true, json: async () => [{ date: '2026-10-01', name: 'National Day', localName: '国庆节' }] } : { ok: true, json: async () => [] }),
  })
  check('festival_query 国际纪念日 + 各国公共假日', fest.observances.includes('情人节') && festCn.publicHolidays.some((h) => h.name === 'National Day' && h.countries.includes('CN')), JSON.stringify({ fest, festCn }))

  // ── 高德 ────────────────────────────────────────────────────────────────────
  check('amap 未配置 key 报清晰错误', await rejects(() => registry.execute('amap', { action: 'regeo', lat: 39.9, lon: 116.4 }, ownerCtx), /高德 key 未配置/))
  const setupRes = await registry.execute('amap', { action: 'setup', key: 'test-amap-key', privateKey: 'test-private' }, ownerCtx)
  check('amap setup 保存密钥到工具设置', /已保存/.test(setupRes.data) && readToolSettings(dataDir, 'u1').secrets?.amap?.key === 'test-amap-key')
  const amapCalls = []
  const amapFetch = async (u) => {
    const url = new URL(String(u))
    amapCalls.push(url)
    if (url.pathname === '/v3/geocode/regeo') {
      return { json: async () => ({ status: '1', regeocode: { formatted_address: '北京市昌平区某路1号', addressComponent: { province: '北京市', city: [], district: '昌平区', adcode: '110114', township: '回龙观街道', poi: [{ name: '某某小区' }] } } }) }
    }
    if (url.pathname === '/v3/place/around') {
      return { json: async () => ({ status: '1', pois: [{ name: '兰州拉面', distance: '120', type: '餐饮服务;中餐厅', address: '某街1号', biz_ext: { rating: '4.6' } }] }) }
    }
    if (url.pathname === '/v3/direction/walking') {
      return { json: async () => ({ status: '1', route: { paths: [{ distance: '1800', duration: '1440', steps: [{ instruction: '向东步行 300 米' }, { instruction: '右转进入某路' }] }] } }) }
    }
    if (url.pathname === '/v3/geocode/geo') {
      return { json: async () => ({ status: '1', geocodes: [{ location: '116.4,39.9', adcode: '110114' }] }) }
    }
    if (url.pathname === '/v3/weather/weatherInfo') {
      return { json: async () => ({ status: '1', lives: [{ city: '昌平区', weather: '晴', temperature: '3', humidity: '40', winddirection: '西北', windpower: '≤3', reporttime: '2026-12-26 22:00:00' }] }) }
    }
    return { json: async () => ({ status: '0', info: 'UNKNOWN' }) }
  }
  const regeoText = await handleAmap({ dataDir, userId: 'u1', args: { action: 'regeo', lat: 39.9, lon: 116.4 }, fetchImpl: amapFetch })
  const poiText = await handleAmap({ dataDir, userId: 'u1', args: { action: 'poi', lat: 39.9, lon: 116.4, keywords: '拉面', radius: 1500 }, fetchImpl: amapFetch })
  const routeText = await handleAmap({ dataDir, userId: 'u1', args: { action: 'route', origin: '116.4,39.9', destination: '某公园', mode: 'walking' }, fetchImpl: amapFetch })
  const weatherAmap = await handleAmap({ dataDir, userId: 'u1', args: { action: 'weather', city: '北京' }, fetchImpl: amapFetch })
  const regeoUrl = amapCalls.find((u) => u.pathname === '/v3/geocode/regeo')
  check('amap regeo / poi / route / weather 输出与签名', /北京市昌平区某路1号/.test(regeoText) && /兰州拉面.*120m/.test(poiText)
    && /1\.8 公里，约 24 分钟/.test(routeText) && /晴.*3°C/.test(weatherAmap)
    && regeoUrl?.searchParams.get('key') === 'test-amap-key' && !!regeoUrl?.searchParams.get('sig'), JSON.stringify({ regeoText, poiText, routeText, weatherAmap }))

  // ── 笔记 ────────────────────────────────────────────────────────────────────
  const n1 = await registry.execute('notes.add', { type: 'task', title: '写周报', due: '2026-12-27', content: '记得附上数据' }, ownerCtx)
  const n2 = await registry.execute('notes.add', { type: 'note', tag: 'ideas', title: '新点子', content: '做个极简记账' }, ownerCtx)
  const n3 = await registry.execute('notes.add', { type: 'schedule', title: '周五复盘', due: '2026-12-28' }, ownerCtx)
  const tRead = await registry.execute('notes.read', { type: 'task' }, ownerCtx)
  const done = await registry.execute('notes.task_done', { keyword: '周报' }, ownerCtx)
  const tRead2 = await registry.execute('notes.read', { type: 'task' }, ownerCtx)
  const noteList = await registry.execute('notes.read', { type: 'note' }, ownerCtx)
  const noteRead = await registry.execute('notes.read', { type: 'note', tag: 'ideas' }, ownerCtx)
  check('notes 待办 / 笔记 / 日程文本 CRUD', /已添加任务/.test(n1.data) && /已添加笔记 \[ideas\]/.test(n2.data) && /已添加日程/.test(n3.data)
    && /- \[ \] \*\*写周报\*\* \(due: 2026-12-27\)/.test(tRead.data) && /已标记 1 条任务为完成/.test(done.data)
    && /- \[x\] \*\*写周报\*\*/.test(tRead2.data) && /ideas\.md/.test(noteList.data) && /做个极简记账/.test(noteRead.data), JSON.stringify({ tRead: tRead.data }))
  check('notes 用户隔离（u2 看不到 u1 的笔记）', /暂无待办/.test((await registry.execute('notes.read', { type: 'task' }, userCtx)).data))

  // ── file_builder：md / txt / docx / xlsx / pdf ───────────────────────────────
  const blocks = [
    { type: 'heading', level: 1, text: '项目周报' },
    { type: 'paragraph', text: '本周完成了北极星工具补齐。' },
    { type: 'list', items: ['扩展工具', '工具管理'] },
    { type: 'table', header: ['模块', '状态'], rows: [['天气', '完成'], ['邮件', '完成']] },
    { type: 'code', text: 'console.log(1)' },
  ]
  const mdRes = await registry.execute('file_builder', { format: 'md', title: '周报', blocks, fileName: '周报.md' }, ownerCtx)
  check('file_builder md 生成的附件进入 media 队列', mdRes.data.sent === true && !!mdRes.data.fileId && ownerCtx.media.length === 1 && ownerCtx.media[0].kind === 'file' && ownerCtx.media[0].fileName === '周报.md', JSON.stringify(mdRes.data))
  const mdEntry = files.get('u1', mdRes.data.fileId)
  const mdText = fs.readFileSync(mdEntry.path, 'utf8')
  check('file_builder md 内容正确', mdText.includes('# 周报') && mdText.includes('| 模块 | 状态 |') && mdText.includes('console.log(1)'), mdText.slice(0, 120))
  const txtRes = await registry.execute('file_builder', { format: 'txt', content: '纯文本内容', fileName: 'note.txt' }, ownerCtx)
  check('file_builder txt', files.get('u1', txtRes.data.fileId) && fs.readFileSync(files.get('u1', txtRes.data.fileId).path, 'utf8').includes('纯文本内容'))
  const docxRes = await registry.execute('file_builder', { format: 'docx', title: '测试文档', blocks, fileName: '测试文档.docx' }, ownerCtx)
  const docxEntry = files.get('u1', docxRes.data.fileId)
  const docxBuf = fs.readFileSync(docxEntry.path)
  check('file_builder docx 是合法 zip 且可被 mammoth 读回', docxBuf[0] === 0x50 && docxBuf[1] === 0x4b && /本周完成了北极星工具补齐/.test(await readDocxBuffer(docxBuf, { format: 'text' })), `${docxBuf.length} bytes`)
  const xlsxRes = await registry.execute('file_builder', { format: 'xlsx', fileName: '数据.xlsx', sheets: [{ name: '一月', rows: [['月份', '支出'], ['一月', 120.5], ['二月', 88]] }] }, ownerCtx)
  const xlsxBuf = fs.readFileSync(files.get('u1', xlsxRes.data.fileId).path)
  check('file_builder xlsx 是合法 zip 表格', xlsxBuf[0] === 0x50 && xlsxBuf[1] === 0x4b && xlsxBuf.length > 2000, `${xlsxBuf.length} bytes`)
  const pdfRes = await registry.execute('file_builder', { format: 'pdf', title: '测试 PDF', blocks, fileName: '测试.pdf' }, ownerCtx)
  const pdfBuf = fs.readFileSync(files.get('u1', pdfRes.data.fileId).path)
  check('file_builder pdf 是合法 PDF', pdfBuf.subarray(0, 5).toString('latin1') === '%PDF-' && pdfBuf.includes('%EOF'), `${pdfBuf.length} bytes`)
  const noFontDoc = { registerFont: () => { throw new Error('font unavailable') } }
  check('PDF 英文内容无 CJK 字体时使用 Helvetica', pickFont(noFontDoc, 'English only', []) === 'Helvetica')
  check('PDF 中日韩内容无可用字体时明确报错', await rejects(() => pickFont(noFontDoc, { blocks: [{ type: 'paragraph', text: '中文内容' }] }, []), /需要可用的中文字体/))
  check('file_builder 不支持的格式报错', await rejects(() => registry.execute('file_builder', { format: 'pptx', content: 'x' }, ownerCtx), /不支持的格式/))

  // ── read_word ───────────────────────────────────────────────────────────────
  const wordText = await registry.execute('read_word', { fileId: docxRes.data.fileId }, ownerCtx)
  check('read_word 按 fileId 解析 docx', /本周完成了北极星工具补齐/.test(wordText.data) && /测试文档/.test(wordText.data), wordText.data.slice(0, 120))
  const wordMd = await registry.execute('read_word', { fileId: docxRes.data.fileId, format: 'markdown' }, ownerCtx)
  check('read_word markdown 格式', /# 测试文档|项目周报/.test(wordMd.data), wordMd.data.slice(0, 120))
  check('read_word 拒绝非 docx', await rejects(() => registry.execute('read_word', { fileId: mdRes.data.fileId }, ownerCtx), /只支持 \.docx/))
  check('read_word 拒绝越界路径', await rejects(() => registry.execute('read_word', { path: '../../etc/passwd' }, ownerCtx), /越界|路径/))
  check('read_word 拒绝其他用户的 fileId', await rejects(() => registry.execute('read_word', { fileId: docxRes.data.fileId }, userCtx), /找不到文件/))

  // ── unzip_file ──────────────────────────────────────────────────────────────
  const zipSrc = path.join(tmp, 'zip-src')
  fs.mkdirSync(path.join(zipSrc, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(zipSrc, 'a.txt'), 'hello zip')
  fs.writeFileSync(path.join(zipSrc, 'sub', 'b.txt'), 'second file')
  const zipOut = path.join(tmp, '测试包.zip')
  const sevenZip = (await import('7zip-min')).default
  await new Promise((resolve, reject) => sevenZip.pack(zipSrc, zipOut, (err) => (err ? reject(err) : resolve())))
  const zipEntry = files.saveInbound('u1', { name: '测试包.zip', buffer: fs.readFileSync(zipOut), mime: 'application/zip' })
  const unzipRes = await registry.execute('unzip_file', { fileId: zipEntry.id }, ownerCtx)
  const unzipBase = path.join(dataDir, 'users', 'u1', 'files', 'unzipped')
  const unzipDir = fs.readdirSync(unzipBase)[0]
  const allFiles = []
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name)
      if (fs.statSync(full).isDirectory()) walk(full)
      else allFiles.push(name)
    }
  }
  if (unzipDir) walk(path.join(unzipBase, unzipDir))
  const extractedOk = allFiles.includes('a.txt') && allFiles.includes('b.txt')
  check('unzip_file 解压 zip 并统计文件数', /解压成功/.test(unzipRes.data) && /文件数：2 个/.test(unzipRes.data) && !!extractedOk, unzipRes.data)
  check('camera capability is advertised', TIANJI_CAPS.includes('camera'))
  const cameraSchema = registry.schemas({ userId: ownerCtx.userId, role: ownerCtx.role }).find((t) => t.name === 'camera')
  check('camera schema 仅 owner 可见并暴露约定参数', !!cameraSchema && !schemaNames(userCtx).includes('camera')
    && ['device', 'cameraName', 'sendToUser', 'fileName'].every((key) => cameraSchema.inputSchema.properties[key])
    && cameraSchema.inputSchema.properties.cameraName.description.includes('1080P USB Camera'))
  check('普通用户执行 camera 被拒绝', await rejects(() => registry.execute('camera', {}, userCtx), /仅 owner/))
  const cameraBefore = ownerCtx.media.length
  const cameraResult = await registry.execute('camera', { device: 'pc-camera-1', cameraName: '1080P USB Camera', fileName: 'front.jpeg' }, ownerCtx)
  const cameraCall = deviceCalls.findLast((c) => c.tool === 'camera')
  const cameraFile = files.get('u1', cameraResult.data.fileId)
  check('camera 经设备路由并转存为 JPEG 图片消息', cameraCall?.options.target === 'pc-camera-1'
    && cameraCall?.args.cameraName === '1080P USB Camera' && cameraCall?.options.timeoutMs === 60000
    && cameraResult.data.mime === 'image/jpeg' && cameraResult.data.fileName === 'front.jpg'
    && /^file_/.test(cameraResult.data.fileId || '') && ownerCtx.media.length === cameraBefore + 1
    && cameraFile?.mime === 'image/jpeg', JSON.stringify(cameraResult.data))
  const noSendBefore = ownerCtx.media.length
  const noSendResult = await registry.execute('camera', { sendToUser: false }, ownerCtx)
  const noSendFile = files.get('u1', noSendResult.data.fileId)
  check('camera sendToUser=false 仍保存且不发送', !!noSendFile && noSendFile.mime === 'image/jpeg'
    && noSendResult.data.fileName.endsWith('.jpg') && ownerCtx.media.length === noSendBefore
    && /未发送/.test(noSendResult.data.note || ''), JSON.stringify(noSendResult.data))
  const symlinkTarget = path.join(unzipBase, 'symlink-count-check')
  fs.mkdirSync(symlinkTarget, { recursive: true })
  fs.symlinkSync('.', path.join(symlinkTarget, 'self'), 'dir')
  const externalDir = path.join(tmp, 'outside-unzip-target')
  fs.mkdirSync(path.join(externalDir, 'nested'), { recursive: true })
  fs.writeFileSync(path.join(externalDir, 'nested', 'outside.txt'), 'outside')
  fs.symlinkSync(externalDir, path.join(symlinkTarget, 'outside'), 'dir')
  const symlinkCount = await unzipArchive({ archivePath: files.get('u1', zipEntry.id).path, targetDir: symlinkTarget })
  check('unzip_file 统计时不跟随自指或目录外符号链接', symlinkCount.count === 4, JSON.stringify(symlinkCount))
  check('unzip_file 拒绝越界 targetDir', await rejects(() => registry.execute('unzip_file', { fileId: zipEntry.id, targetDir: '../../escape' }, ownerCtx), /越界/))

  // ── abstract_image + 表情库 ──────────────────────────────────────────────────
  const genRes = await registry.execute('abstract_image', { action: 'generate', scene: '猫猫深夜改论文', caption: '麻了', tags: ['论文', '猫'] }, ownerCtx)
  const genData = typeof genRes.data === 'string' ? JSON.parse(genRes.data) : genRes.data
  const genReq = mmRequests.filter((r) => r.kind === 'generate').pop()
  const genPrompt = genReq?.json?.input?.messages?.[0]?.content?.find((p) => p.text)?.text || ''
  check('abstract_image generate 生成并入库并作为图片消息发出', !!genData.libraryId && genData.sent === true && !!genData.fileId
    && ownerCtx.media.some((m) => m.id === genData.fileId) && /抽象/.test(genPrompt) && /猫猫深夜改论文/.test(genPrompt) && /麻了/.test(genPrompt), JSON.stringify(genData))
  check('abstract_image 个人表情库落盘', listStickers(dataDir, 'u1').some((e) => e.id === genData.libraryId && e.caption === '麻了'))
  check('abstract_image 生成仅主人可用', await rejects(() => registry.execute('abstract_image', { action: 'generate', scene: 'x' }, userCtx), /仅限主人/))
  const pubRes = await registry.execute('abstract_image', { action: 'generate', scene: '一只猫在晒太阳', caption: '摆烂', visibility: 'public' }, ownerCtx)
  const pubData = typeof pubRes.data === 'string' ? JSON.parse(pubRes.data) : pubRes.data
  check('abstract_image visibility=public 入共享库', pubData.shared === true && !!pubData.sharedId && listSharedStickers(dataDir).some((e) => e.id === pubData.sharedId))
  const blockedRes = await registry.execute('abstract_image', { action: 'generate', scene: '我的手机号 13800000000 倒霉', caption: '联系我', visibility: 'public', saveToLibrary: false }, ownerCtx)
  const blockedData = typeof blockedRes.data === 'string' ? JSON.parse(blockedRes.data) : blockedRes.data
  check('abstract_image 疑似个人信息强制私有', blockedData.shared === false && /个人信息/.test(blockedData.shareBlocked || '') && !blockedData.libraryId, JSON.stringify(blockedData))
  const listRes = await registry.execute('abstract_image', { action: 'list', scope: 'all' }, userCtx)
  const listData = typeof listRes.data === 'string' ? JSON.parse(listRes.data) : listRes.data
  check('abstract_image list 搜索个人 + 共享库（家人可用）', listData.items.some((e) => e.scope === 'mine' && e.caption === '麻了') === false
    && listData.items.some((e) => e.scope === 'shared' && e.caption === '摆烂'), JSON.stringify(listData).slice(0, 200))
  // u2 自己的个人库为空，但能看到 shared；发送共享表情
  const sendRes = await registry.execute('abstract_image', { action: 'send', scope: 'shared', query: '摆烂' }, userCtx)
  const sendData = typeof sendRes.data === 'string' ? JSON.parse(sendRes.data) : sendRes.data
  check('abstract_image send 从共享库发送', sendData.id === pubData.sharedId && !!sendData.fileId && userCtx.media.some((m) => m.id === sendData.fileId), JSON.stringify(sendData))
  check('abstract_image unshare 普通用户不能撤别人传的', await rejects(() => registry.execute('abstract_image', { action: 'unshare', id: pubData.sharedId }, userCtx), /只有主人/))
  const unshareRes = await registry.execute('abstract_image', { action: 'unshare', id: pubData.sharedId }, ownerCtx)
  check('abstract_image unshare 主人可撤回共享图', /已从家庭共享库撤回/.test(JSON.stringify(unshareRes.data)) && !listSharedStickers(dataDir).some((e) => e.id === pubData.sharedId))

  // ── image_understand ────────────────────────────────────────────────────────
  const imgEntry = files.saveInbound('u1', { name: 'cat.png', buffer: fakeImage, mime: 'image/png' })
  const iuRes = await registry.execute('image_understand', { fileId: imgEntry.id, question: '这是什么动物' }, ownerCtx)
  const iuReq = mmRequests.filter((r) => r.kind === 'understand').pop()
  check('image_understand 按 fileId 调用视觉模型', /这是一只测试猫/.test(iuRes.data) && /这是什么动物/.test(iuRes.data), iuRes.data)
  check('image_understand 请求包含图片 data URI', iuReq && iuReq.json.messages[0].content[0].type === 'image_url' && iuReq.json.messages[0].content[0].image_url.url.startsWith('data:image/png;base64,'))
  check('image_understand 非图片文件报错', await rejects(() => registry.execute('image_understand', { fileId: docxRes.data.fileId }, ownerCtx), /不是图片/))

  // ── video_understand ────────────────────────────────────────────────────────
  if (!videoUnderstandingAvailable()) {
    check('video_understand 未安装 ffmpeg 时给出明确错误', await rejects(() => registry.execute('video_understand', { fileId: imgEntry.id }, ownerCtx), /未安装 ffmpeg|只支持|视频/))
    console.log('⚠️ 本机没有 ffmpeg，视频理解只验证了错误分支（云端安装 ffmpeg 后再跑会实测抽帧）')
  } else {
    const ffmpegCandidates = [
      process.env.POLARIS_FFMPEG_DIR
        ? path.join(process.env.POLARIS_FFMPEG_DIR, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
        : '',
      process.env.POLARIS_FFMPEG_DIR
        ? path.join(process.env.POLARIS_FFMPEG_DIR, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
        : '',
      '/opt/polaris/tools/ffmpeg/bin/ffmpeg',
      process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg',
    ].filter(Boolean)
    const ffmpegBin = ffmpegCandidates.find((p) => !path.isAbsolute(p) || fs.existsSync(p))
    const vidPath = path.join(tmp, 'test.mp4')
    execFileSync(ffmpegBin, ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10', '-pix_fmt', 'yuv420p', vidPath], { stdio: 'pipe', timeout: 30000 })
    const vidEntry = files.saveInbound('u1', { name: 'test.mp4', buffer: fs.readFileSync(vidPath), mime: 'video/mp4' })
    const vuRes = await registry.execute('video_understand', { fileId: vidEntry.id, question: '视频里有什么', frames: 4 }, ownerCtx)
    const vuReq = mmRequests.filter((r) => r.kind === 'understand').pop()
    const vuImages = vuReq.json.messages[0].content.filter((p) => p.type === 'image_url').length
    check('video_understand 抽帧并交给视觉模型分析', /视频理解/.test(vuRes.data) && /抽帧 4 张/.test(vuRes.data) && /视频分析：共4帧/.test(vuRes.data) && vuImages === 4, vuRes.data.slice(0, 200))
  }

  // ── email（配置 / 环境变量回退；不连真实 IMAP）────────────────────────────────
  check('email 未配置报清晰错误', await rejects(() => registry.execute('email', { action: 'list' }, ownerCtx), /邮箱未配置/))
  process.env.POLARIS_EMAIL_USER = 'smoke@163.com'
  process.env.POLARIS_EMAIL_PASS = 'auth-code'
  const envCfg = resolveEmailConfig(dataDir, 'u9')
  delete process.env.POLARIS_EMAIL_USER
  delete process.env.POLARIS_EMAIL_PASS
  check('email 支持环境变量回退配置', envCfg?.email === 'smoke@163.com' && envCfg?.imapHost === 'imap.163.com' && envCfg?.imapPort === 993)

  // ── 设置页工具目录：amap / email 可配置 + 新工具元数据 ─────────────────────────
  const cat = listCatalog({ dataDir, tools: registry, userId: 'u1', role: 'owner' })
  const ids = cat.map((t) => t.id)
  check('目录含全部扩展工具', ['weather_query', 'amap', 'cn_calendar', 'festival_query', 'notes.add', 'notes.read', 'notes.task_done',
    'file_builder', 'read_word', 'unzip_file', 'abstract_image', 'image_understand', 'video_understand', 'email', 'camera'].every((id) => ids.includes(id)), ids.join(','))
  check('amap / email 在设置页可配置（configFields 含密钥字段）', cat.find((t) => t.id === 'amap')?.configEditable === true
    && cat.find((t) => t.id === 'amap')?.configFields?.some((f) => f.key === 'key' && f.secret)
    && cat.find((t) => t.id === 'email')?.configFields?.some((f) => f.key === 'password' && f.secret))
  check('camera 出现在工具目录并标记为主人权限', cat.find((t) => t.id === 'camera')?.access === 'owner'
    && /摄像头/.test(cat.find((t) => t.id === 'camera')?.summary || ''))
  const amapDetail = getCatalogTool({ dataDir, tools: registry, userId: 'u1', role: 'owner', id: 'amap' })
  check('amap 详情 hasSecrets 不回显密钥值', amapDetail.hasSecrets?.key === true && amapDetail.config?.key === undefined)
  const saved = updateCatalogTool({ dataDir, tools: registry, userId: 'u1', role: 'owner', id: 'amap', body: { config: {}, secrets: { key: 'from-settings' } } })
  check('设置页保存 amap 密钥', saved.hasSecrets?.key === true && readToolSettings(dataDir, 'u1').secrets?.amap?.key === 'from-settings')

  // ── 设备工具（天玑桌面）：owner 限定 + 截图回传媒体 ─────────────────────────────
  check('天玑能力表含桌面工具', ['screenshot', 'camera', 'mouse_control', 'keyboard_control', 'input_session', 'browser_control'].every((c) => TIANJI_CAPS.includes(c)))
  check('键鼠模拟工具仅 owner 可见', schemaNames(ownerCtx).includes('screenshot') && schemaNames(ownerCtx).includes('mouse_control')
    && schemaNames(ownerCtx).includes('browser_control') && !schemaNames(userCtx).includes('screenshot') && !schemaNames(userCtx).includes('mouse_control'))
  check('普通用户执行桌面设备工具被拒绝', await rejects(() => registry.execute('mouse_control', { action: 'position' }, userCtx), /仅 owner/))
  const shotBefore = ownerCtx.media.length
  const shotRes = await registry.execute('screenshot', { mode: 'screen' }, ownerCtx)
  check('screenshot 返回 fileId 并进入媒体队列（去掉 imageBase64）', /^file_/.test(shotRes.data.fileId || '') && shotRes.data.imageBase64 === undefined
    && ownerCtx.media.length === shotBefore + 1 && deviceCalls.some((c) => c.tool === 'screenshot'), JSON.stringify(shotRes.data))
  const shotFile = files.get('u1', shotRes.data.fileId)
  check('截图文件可被 image_understand 使用', !!shotFile && shotFile.mime === 'image/png')
  const shotCtxFile = await registry.execute('image_understand', { fileId: shotRes.data.fileId, question: '图里有什么' }, ownerCtx)
  check('image_understand 可读截图 fileId', /这是一只测试猫/.test(shotCtxFile.data))
  // 清理键鼠会话守护进程（若测试机上有在跑）——不触发实际键鼠操作
  check('parseCombo 解析组合键', JSON.stringify(parseCombo('ctrl+shift+s')) === JSON.stringify([17, 16, 83]) && parseCombo('enter')[0] === 13)
} catch (err) {
  failed++
  console.error('❌ 冒烟异常：', err)
} finally {
  try { await new Promise((resolve) => mmServer.close(resolve)) } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

console.log(`\n${failed ? '❌' : '✅'} 扩展系统工具冒烟：${passed} 通过，${failed} 失败`)
process.exit(failed ? 1 : 0)

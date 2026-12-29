/**
 * Tianji（PC 执行器）桌面能力：截图 / 键鼠模拟 / 键鼠会话 / 无感浏览器控制。
 *
 *   - screenshot / mouse_control / keyboard_control / input_session：Windows PowerShell + user32（沿用 Jarvis 的 win32-input）
 *   - browser_control：playwright-core + 持久化 profile（Windows 优先系统 Edge，其次 Chrome）
 *
 * 截图与浏览器 shot 统一返回 imageBase64，由服务端转存为用户文件并作为图片消息发给用户。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { runInput, parseCombo, ensureDaemon, stopDaemon, daemonStatus } from './win32-input.mjs'

// ── 截图（Windows PowerShell + .NET） ──────────────────────────────────────────

const SCREENSHOT_PS = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ArgsJson = __ARGS__
$opt = $ArgsJson | ConvertFrom-Json

Add-Type -AssemblyName System.Windows.Forms, System.Drawing

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DpiHelper {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[DpiHelper]::SetProcessDPIAware() | Out-Null

Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class Win32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
"@

$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
$left = $vs.Left
$top = $vs.Top
$width = $vs.Width
$height = $vs.Height
$windowTitle = ''

if ($opt.mode -eq 'region') {
  $left = [int]$opt.x
  $top = [int]$opt.y
  $width = [int]$opt.width
  $height = [int]$opt.height
}

if ($opt.mode -eq 'window') {
  $needle = ([string]$opt.window).ToLower()
  if (-not $needle) { Write-Output '{"ok":false,"error":"window-title-missing"}'; exit 0 }

  $script:found = [IntPtr]::Zero
  $script:foundTitle = ''
  $cb = [Win32+EnumWindowsProc]{
    param($hWnd, $lParam)
    if ([Win32]::IsWindowVisible($hWnd)) {
      $sb = New-Object System.Text.StringBuilder 512
      [Win32]::GetWindowText($hWnd, $sb, 512) | Out-Null
      $t = $sb.ToString()
      if ($t -and $t.ToLower().Contains($needle)) {
        $script:found = $hWnd
        $script:foundTitle = $t
        return $false
      }
    }
    return $true
  }
  [Win32]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null

  if ($script:found -eq [IntPtr]::Zero) {
    Write-Output '{"ok":false,"error":"window-not-found"}'
    exit 0
  }

  if ($opt.bringToFront -ne $false) {
    if ([Win32]::IsIconic($script:found)) {
      [Win32]::ShowWindow($script:found, 9) | Out-Null
    }
    [Win32]::SetForegroundWindow($script:found) | Out-Null
    Start-Sleep -Milliseconds 400
  }

  $r = New-Object Win32+RECT
  [Win32]::GetWindowRect($script:found, [ref]$r) | Out-Null
  $left = $r.Left
  $top = $r.Top
  $width = $r.Right - $r.Left
  $height = $r.Bottom - $r.Top
  $windowTitle = $script:foundTitle
}

$maxRight = $vs.Left + $vs.Width
$maxBottom = $vs.Top + $vs.Height
if ($left -lt $vs.Left) { $width = $width - ($vs.Left - $left); $left = $vs.Left }
if ($top -lt $vs.Top) { $height = $height - ($vs.Top - $top); $top = $vs.Top }
if (($left + $width) -gt $maxRight) { $width = $maxRight - $left }
if (($top + $height) -gt $maxBottom) { $height = $maxBottom - $top }
if ($width -le 0 -or $height -le 0) {
  Write-Output '{"ok":false,"error":"invalid-region"}'
  exit 0
}

$bmp = New-Object System.Drawing.Bitmap $width, $height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($left, $top, 0, 0, $bmp.Size)
$bmp.Save($opt.out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose()
$bmp.Dispose()

$titleEscaped = $windowTitle.Replace('\\\\', '\\\\\\\\').Replace('"', '\\"')
Write-Output ('{"ok":true,"left":' + $left + ',"top":' + $top + ',"width":' + $width + ',"height":' + $height + ',"windowTitle":"' + $titleEscaped + '"}')
`

const SCREENSHOT_ERRORS = {
  'window-not-found': '没有找到标题匹配的可见窗口',
  'window-title-missing': 'window 模式需要提供窗口标题关键词',
  'invalid-region': '截图区域无效（宽或高小于等于 0，或完全在屏幕外）',
}

export function screenshot(args = {}) {
  if (process.platform !== 'win32') throw new Error('截图仅支持 Windows 天玑 PC 执行器')
  const opt = {
    mode: args.mode || 'screen',
    out: path.join(os.tmpdir(), `polaris_shot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.png`),
  }
  if (opt.mode === 'region') {
    opt.x = Number(args.x)
    opt.y = Number(args.y)
    opt.width = Number(args.width)
    opt.height = Number(args.height)
    if (![opt.x, opt.y, opt.width, opt.height].every(Number.isFinite) || opt.width <= 0 || opt.height <= 0) {
      throw new Error('region 截图需要数字 x / y / width / height')
    }
  }
  if (opt.mode === 'window') {
    opt.window = String(args.window || '')
    opt.bringToFront = args.bringToFront !== false
  }
  const json = JSON.stringify(opt)
  const script = SCREENSHOT_PS.replace('__ARGS__', `'${json.replace(/'/g, "''")}'`)
  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const stdout = execFileSync('powershell', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded,
    ], { encoding: 'utf8', timeout: 25000, stdio: 'pipe' })
    const line = String(stdout).trim().split(/\r?\n/).filter(Boolean).pop() || '{}'
    let res
    try { res = JSON.parse(line) } catch { throw new Error(`截图脚本返回异常：${line.slice(0, 200)}`) }
    if (!res.ok) throw new Error(SCREENSHOT_ERRORS[res.error] || `截图失败：${res.error}`)
    const buffer = fs.readFileSync(opt.out)
    return {
      width: res.width,
      height: res.height,
      sizeBytes: buffer.length,
      ...(res.windowTitle ? { windowTitle: res.windowTitle } : {}),
      fileName: args.fileName || `screenshot_${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}.png`,
      mime: 'image/png',
      imageBase64: buffer.toString('base64'),
      sendToUser: args.sendToUser !== false,
    }
  } finally {
    try { fs.unlinkSync(opt.out) } catch {}
  }
}

// ── 键鼠模拟（复用 win32-input.mjs） ──────────────────────────────────────────

const FFMPEG_PATH = 'E:\\Jarvis\\tools\\ffmpeg\\bin\\ffmpeg.exe'

function jpegDimensions(buffer) {
  let offset = 2
  while (offset + 4 < buffer.length) {
    if (buffer[offset] !== 0xff) { offset++; continue }
    const marker = buffer[offset + 1]
    offset += 2
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue
    const length = buffer.readUInt16BE(offset)
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return { height: buffer.readUInt16BE(offset + 3), width: buffer.readUInt16BE(offset + 5) }
    }
    offset += length
  }
  return {}
}

function cameraCaptureError(cameraName, err) {
  const detail = String(err?.stderr || err?.message || err || '').trim()
  const text = detail.toLowerCase()
  let reason = 'ffmpeg 抓取失败'
  if (text.includes('no devices found') || text.includes('could not find video device')
    || text.includes('does not exist') || text.includes('cannot find')) {
    reason = '摄像头设备不存在或无法访问'
  } else if (text.includes('busy') || text.includes('in use') || text.includes('already in use')
    || text.includes('could not start graph') || text.includes('failed to start')) {
    reason = '摄像头设备可能已被其他程序占用或无法启动'
  } else if (text.includes('permission') || text.includes('access is denied') || text.includes('not permitted')) {
    reason = '摄像头权限失败'
  } else if (['ENOENT', 'EACCES', 'EPERM'].includes(err?.code)
    && String(err?.syscall || '').toLowerCase().includes('spawn')) {
    reason = 'ffmpeg 不可用'
  }
  return new Error(`摄像头“${cameraName}”${reason}：${detail || '未返回 ffmpeg 诊断信息'}`)
}

export function camera(args = {}) {
  if (process.platform !== 'win32') throw new Error('camera 仅支持 Windows 天玑 PC 执行器')
  const cameraName = String(args.cameraName || '1080P USB Camera')
  const out = path.join(os.tmpdir(), `polaris_camera_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.jpg`)
  const input = `video=${cameraName}`
  const run = (request1080p) => execFileSync(FFMPEG_PATH, [
    '-hide_banner', '-loglevel', 'error', '-f', 'dshow',
    ...(request1080p ? ['-video_size', '1920x1080'] : []),
    '-i', input, '-frames:v', '1', '-q:v', '2', '-y', out,
  ], { encoding: 'utf8', timeout: 25000, stdio: 'pipe', windowsHide: true })
  try {
    if (!fs.existsSync(FFMPEG_PATH)) throw new Error(`找不到 ffmpeg：${FFMPEG_PATH}`)
    try { run(true) } catch {
      try { run(false) } catch (err) {
        throw cameraCaptureError(cameraName, err)
      }
    }
    const buffer = fs.readFileSync(out)
    if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
      throw new Error(`摄像头“${cameraName}”未生成有效 JPEG 图片`)
    }
    return {
      imageBase64: buffer.toString('base64'),
      mime: 'image/jpeg',
      fileName: args.fileName || `camera_${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}.jpg`,
      sendToUser: args.sendToUser !== false,
      ...jpegDimensions(buffer),
    }
  } catch (err) {
    const message = String(err?.message || '')
    if (message.startsWith('找不到 ffmpeg：') || message.startsWith('摄像头“')) throw err
    throw cameraCaptureError(cameraName, err)
  } finally {
    fs.rmSync(out, { force: true })
  }
}

const MOUSE_OVERLAY = {
  move: 'Polaris 正在移动鼠标…',
  click: 'Polaris 正在操作鼠标（点击）…',
  scroll: 'Polaris 正在滚动页面…',
  drag: 'Polaris 正在拖拽…',
}

function buildMouseOpt(args = {}) {
  const action = args.action
  const opt = { kind: 'mouse', action }
  if (MOUSE_OVERLAY[action]) opt.overlayText = MOUSE_OVERLAY[action]
  if (args.window) opt.window = String(args.window)
  if (args.x !== undefined) opt.x = Number(args.x)
  if (args.y !== undefined) opt.y = Number(args.y)
  if (args.button) opt.button = args.button
  if (args.double !== undefined) opt.double = !!args.double
  if (args.direction) opt.direction = args.direction
  if (args.amount !== undefined) opt.amount = Number(args.amount)
  if (args.toX !== undefined) opt.toX = Number(args.toX)
  if (args.toY !== undefined) opt.toY = Number(args.toY)
  if (['move', 'click', 'drag'].includes(action) && action !== 'click' && (opt.x === undefined || opt.y === undefined)) {
    throw new Error(`${action} 操作需要提供 x / y 坐标`)
  }
  if (action === 'drag' && (opt.toX === undefined || opt.toY === undefined)) {
    throw new Error('drag 操作需要提供 toX / toY 目标坐标')
  }
  if (!['position', 'move', 'click', 'scroll', 'drag'].includes(action)) {
    throw new Error('未知的 mouse 操作')
  }
  return opt
}

function buildKeyboardOpt(args = {}) {
  const action = args.action
  const opt = { kind: 'keyboard', action }
  if (args.window) opt.window = String(args.window)
  if (action === 'type') {
    const text = String(args.text ?? '')
    if (!text) throw new Error('type 操作需要提供 text')
    if (text.length > 4000) throw new Error('单次输入不能超过 4000 字')
    opt.text = text
    opt.overlayText = 'Polaris 正在输入文字…'
    return opt
  }
  if (action === 'press') {
    if (!args.keys) throw new Error('press 操作需要提供 keys，例如 ctrl+c 或 enter')
    opt.vks = parseCombo(args.keys)
    opt.overlayText = 'Polaris 正在按键…'
    if (args.repeat !== undefined) opt.repeat = Number(args.repeat)
    if (args.intervalMs !== undefined) opt.intervalMs = Number(args.intervalMs)
    return opt
  }
  throw new Error('未知的 keyboard 操作')
}

export async function mouseControl(args = {}) {
  if (process.platform !== 'win32') throw new Error('鼠标模拟仅支持 Windows 天玑 PC 执行器')
  return runInput(buildMouseOpt(args))
}

export async function keyboardControl(args = {}) {
  if (process.platform !== 'win32') throw new Error('键盘模拟仅支持 Windows 天玑 PC 执行器')
  return runInput(buildKeyboardOpt(args))
}

export async function inputSession(args = {}) {
  if (process.platform !== 'win32') throw new Error('键鼠会话仅支持 Windows 天玑 PC 执行器')
  const action = args.action || 'status'
  if (action === 'start') {
    const r = await ensureDaemon()
    return {
      started: true,
      reused: !r.started,
      message: `控制会话已开始${r.started ? '（守护进程已启动）' : '（复用已有会话）'}；键鼠操作现在走快速通道（毫秒级），按 Esc 或 input_session stop 结束。`,
    }
  }
  if (action === 'stop') {
    const r = await stopDaemon()
    return { stopped: r.stopped, message: r.stopped ? '控制会话已结束，提示浮标已隐藏。' : '当前没有运行中的控制会话。' }
  }
  if (action === 'status') {
    const s = await daemonStatus()
    return { running: s.running, port: s.port, message: s.running ? '控制会话运行中，键鼠操作走快速通道。' : '当前没有控制会话，键鼠操作走一次性模式（每次约 1-2 秒）。' }
  }
  throw new Error(`未知 action：${action}`)
}

// ── 无感浏览器控制（playwright-core + 持久化 profile） ─────────────────────────

const BROWSER_PROFILE = path.join(os.homedir(), '.polaris', 'browser-profile')
const BROWSER_IDLE_MS = 5 * 60 * 1000
let browserCtx = null
let browserPage = null
let browserTimer = null
let browserChannelUsed = null

function resetBrowserIdle() {
  if (browserTimer) clearTimeout(browserTimer)
  browserTimer = setTimeout(() => {
    closeBrowser().catch(() => {})
  }, BROWSER_IDLE_MS)
  browserTimer.unref?.()
}

async function closeBrowser() {
  if (browserTimer) { clearTimeout(browserTimer); browserTimer = null }
  const ctx = browserCtx
  browserCtx = null
  browserPage = null
  browserChannelUsed = null
  if (ctx) { try { await ctx.close() } catch {} }
}

async function ensureBrowserPage() {
  if (browserCtx) {
    if (!browserPage || browserPage.isClosed()) {
      const pages = browserCtx.pages()
      browserPage = pages[0] || await browserCtx.newPage()
    }
    return browserPage
  }
  const { chromium } = await import('playwright-core')
  fs.mkdirSync(BROWSER_PROFILE, { recursive: true })
  const channels = process.platform === 'win32' ? ['msedge', 'chrome', undefined] : [undefined]
  let lastErr = null
  for (const channel of channels) {
    try {
      browserCtx = await chromium.launchPersistentContext(BROWSER_PROFILE, {
        ...(channel ? { channel } : {}),
        headless: true,
        viewport: { width: 1440, height: 900 },
      })
      browserChannelUsed = channel || 'chromium'
      const pages = browserCtx.pages()
      browserPage = pages[0] || await browserCtx.newPage()
      browserCtx.on('page', (p) => { if (!browserPage || browserPage.isClosed()) browserPage = p })
      break
    } catch (err) {
      lastErr = err
      browserCtx = null
    }
  }
  if (!browserCtx) {
    throw new Error(`浏览器启动失败（需要本机安装 Edge/Chrome 或 Playwright 浏览器）：${lastErr?.message || lastErr}`)
  }
  resetBrowserIdle()
  return browserPage
}

export async function browserControl(args = {}) {
  const action = String(args.action || '')
  if (action === 'close') {
    await closeBrowser()
    return { closed: true }
  }
  const pg = await ensureBrowserPage()
  resetBrowserIdle()
  const timeout = Number(args.timeout) || undefined
  switch (action) {
    case 'open': {
      if (!args.url) throw new Error('open 需要 url')
      await pg.goto(String(args.url), { waitUntil: 'domcontentloaded', timeout: timeout || 30000 })
      return { url: pg.url(), title: await pg.title() }
    }
    case 'click': {
      const t = { timeout: timeout || 10000 }
      if (args.selector) await pg.click(args.selector, t)
      else if (args.text) await pg.getByText(String(args.text), { exact: false }).first().click(t)
      else if (args.role && args.name) await pg.getByRole(String(args.role), { name: String(args.name) }).first().click(t)
      else throw new Error('click 需要 selector / text / (role+name)')
      return { clicked: true }
    }
    case 'fill': {
      if (!args.selector) throw new Error('fill 需要 selector')
      await pg.fill(args.selector, args.value ?? '')
      return { ok: true }
    }
    case 'type': {
      await pg.keyboard.type(String(args.text || ''), { delay: args.delay ?? 10 })
      return { ok: true }
    }
    case 'press': {
      await pg.keyboard.press(String(args.key || 'Enter'))
      return { ok: true }
    }
    case 'text':
      return { text: await pg.evaluate(() => (document.body ? document.body.innerText.slice(0, 100000) : '')) }
    case 'html':
      return { html: await pg.evaluate(() => document.documentElement.outerHTML.slice(0, 200000)) }
    case 'title':
      return { title: await pg.title() }
    case 'url':
      return { url: pg.url() }
    case 'eval': {
      if (!args.code) throw new Error('eval 需要 code')
      const value = await pg.evaluate(String(args.code))
      return { value: value === undefined ? null : value }
    }
    case 'wait': {
      if (args.selector) await pg.waitForSelector(args.selector, { timeout: timeout || 15000 })
      else await new Promise((r) => setTimeout(r, Number(args.ms) || 1000))
      return { ok: true }
    }
    case 'shot': {
      const buffer = await pg.screenshot({ fullPage: !!args.full })
      return {
        imageBase64: buffer.toString('base64'),
        mime: 'image/png',
        sizeBytes: buffer.length,
        url: pg.url(),
        title: await pg.title(),
        fileName: `browser_${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}.png`,
        sendToUser: true,
      }
    }
    case 'tabs': {
      const pages = browserCtx ? browserCtx.pages() : [pg]
      const out = []
      for (let i = 0; i < pages.length; i++) {
        out.push({ i, url: pages[i].url(), title: i === 0 ? await pg.title().catch(() => '') : '' })
      }
      return { tabs: out }
    }
    case 'newtab': {
      if (!browserCtx) throw new Error('浏览器未启动')
      browserPage = await browserCtx.newPage()
      if (args.url) await browserPage.goto(String(args.url), { waitUntil: 'domcontentloaded', timeout: timeout || 30000 })
      return { url: browserPage.url() }
    }
    default:
      throw new Error(`未知浏览器操作：${action}`)
  }
}

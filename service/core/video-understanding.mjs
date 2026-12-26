/**
 * 视频理解：ffmpeg 抽帧 + 视觉大模型（config.multimodal.videoUnderstanding，默认阿里云百炼 qwen3.8-omni-flash）。
 *
 * 流程：
 *   1. ffprobe 读元数据（时长/分辨率/fps/编码/音轨）
 *   2. ffmpeg 按时间均匀或固定间隔抽帧（JPEG，限宽），存到
 *      data/users/<uid>/files/video-frames/<批次>/（保留 7 天、最近 30 批）
 *   3. 把所有帧按时间顺序拼成一次多图请求交给视觉模型分析（只处理画面，不做音频转写）
 *
 * ffmpeg / ffprobe 查找顺序：
 *   1. 环境变量 POLARIS_FFMPEG_DIR
 *   2. /opt/polaris/tools/ffmpeg/bin（云端静态安装位置）
 *   3. 系统 PATH
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { videoFramesRoot } from './paths.mjs'
import { isCapabilityConfigured, understandImages } from './multimodal.mjs'

const MAX_FRAMES = 24
const FRAME_KEEP_DAYS = 7
const FRAME_KEEP_BATCHES = 30
const DEFAULT_QUESTION = '请按时间顺序描述这个视频的画面内容：主体、动作、场景以及随时间的变化。'

function findBin(name) {
  const envDir = process.env.POLARIS_FFMPEG_DIR || ''
  const exe = process.platform === 'win32' ? `${name}.exe` : name
  const candidates = [
    envDir ? path.join(envDir, 'bin', exe) : '',
    envDir ? path.join(envDir, exe) : '',
    path.join('/opt/polaris/tools/ffmpeg/bin', exe),
    path.join('/opt/polaris/tools/ffmpeg/bin', name),
  ].filter(Boolean)
  for (const file of candidates) {
    try { fs.accessSync(file, fs.constants.X_OK); return file } catch {}
  }
  try {
    const which = process.platform === 'win32' ? 'where.exe' : 'which'
    const out = execFileSync(which, [name], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0]
    if (out && fs.existsSync(out)) return out
  } catch {}
  return ''
}

export function videoUnderstandingAvailable() {
  return !!(findBin('ffmpeg') && findBin('ffprobe'))
}

function probeVideo(filePath, ffprobe) {
  const raw = execFileSync(ffprobe, [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath,
  ], { encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024, windowsHide: true })
  const data = JSON.parse(raw || '{}')
  const streams = Array.isArray(data.streams) ? data.streams : []
  const video = streams.find((s) => s.codec_type === 'video') || null
  const audio = streams.find((s) => s.codec_type === 'audio') || null
  const format = data.format || {}
  let duration = Number(format.duration) || Number(video?.duration) || 0
  if (!Number.isFinite(duration) || duration <= 0) duration = 0
  let fps = 0
  const rate = String(video?.avg_frame_rate || video?.r_frame_rate || '')
  const [num, den] = rate.split('/').map(Number)
  if (Number.isFinite(num) && Number.isFinite(den) && den > 0) fps = num / den
  return {
    duration,
    width: Number(video?.width) || 0,
    height: Number(video?.height) || 0,
    fps: Number.isFinite(fps) ? Math.round(fps * 100) / 100 : 0,
    videoCodec: video?.codec_name || '',
    hasAudio: !!audio,
    size: Number(format.size) || fs.statSync(filePath).size,
  }
}

function stamp(ts) {
  const s = Math.max(0, Number(ts) || 0)
  const m = Math.floor(s / 60)
  const sec = s - m * 60
  return `${String(m).padStart(2, '0')}m${sec.toFixed(1).padStart(4, '0')}s`
}

export function formatDuration(seconds) {
  const s = Math.max(0, Number(seconds) || 0)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${sec.toFixed(1).padStart(4, '0')}`
  return `${m}:${sec.toFixed(1).padStart(4, '0')}`
}

function pruneBatches(root) {
  if (!fs.existsSync(root)) return
  const now = Date.now()
  const dirs = fs.readdirSync(root).map((name) => {
    const full = path.join(root, name)
    let stat = null
    try { stat = fs.statSync(full) } catch {}
    return stat?.isDirectory() ? { name, full, mtime: stat.mtimeMs } : null
  }).filter(Boolean).sort((a, b) => b.mtime - a.mtime)
  dirs.forEach((dir, index) => {
    if (index >= FRAME_KEEP_BATCHES || now - dir.mtime > FRAME_KEEP_DAYS * 24 * 3600 * 1000) {
      try { fs.rmSync(dir.full, { recursive: true, force: true }) } catch {}
    }
  })
}

function computeFrameTimes({ duration, frames, intervalSeconds, startSeconds, endSeconds }) {
  const start = Math.max(0, Math.min(Number(startSeconds) || 0, duration > 0 ? duration : 0))
  const end = Math.max(start, Math.min(Number(endSeconds) || duration || 0, duration || 0))
  const span = Math.max(0, end - start)
  const interval = Number(intervalSeconds) || 0
  const times = []
  if (interval > 0) {
    for (let t = start; t < end || (span === 0 && times.length === 0); t += interval) {
      times.push(Number(t.toFixed(3)))
      if (times.length >= MAX_FRAMES) break
      if (span === 0) break
    }
    return times
  }
  const count = Math.max(1, Math.min(MAX_FRAMES, Math.floor(Number(frames) || 8)))
  if (span <= 0) return [start]
  for (let i = 0; i < count; i++) {
    // 每段取中点，避免片头片尾黑帧
    times.push(Number((start + span * ((i + 0.5) / count)).toFixed(3)))
  }
  return times
}

function extractFrames({ filePath, ffmpeg, duration, times, outDir, maxWidth }) {
  const width = Math.max(240, Math.min(1920, Number(maxWidth) || 768))
  const frames = []
  for (let i = 0; i < times.length; i++) {
    const ts = times[i]
    const outPath = path.join(outDir, `frame_${String(i + 1).padStart(2, '0')}_${stamp(ts).replace(/[:.]/g, '_')}.jpg`)
    try {
      execFileSync(ffmpeg, [
        '-v', 'error',
        '-ss', String(ts),
        '-i', filePath,
        '-frames:v', '1',
        '-vf', `scale=${width}:-2`,
        '-q:v', '4',
        '-y', outPath,
      ], { encoding: 'utf8', timeout: 30000, windowsHide: true })
      if (fs.existsSync(outPath)) {
        const buffer = fs.readFileSync(outPath)
        if (buffer.length > 0) frames.push({ ts, path: outPath, buffer })
      }
    } catch {}
  }
  return frames
}

/**
 * 视频理解主入口。
 * @returns {Promise<{meta, frames: Array<{ts,label,path}>, analysis: string, model: string}>}
 */
export async function understandVideoFile({
  config,
  dataDir,
  userId,
  filePath,
  question = '',
  model,
  frames = 8,
  intervalSeconds,
  startSeconds,
  endSeconds,
  maxWidth = 768,
  timeoutMs,
} = {}) {
  if (!filePath || !fs.existsSync(filePath)) throw new Error('视频文件不存在或不可读')
  const ffmpeg = findBin('ffmpeg')
  const ffprobe = findBin('ffprobe')
  if (!ffmpeg || !ffprobe) throw new Error('服务端未安装 ffmpeg/ffprobe，无法抽帧分析视频')
  if (!isCapabilityConfigured(config, 'videoUnderstanding')) {
    throw new Error('服务端未配置视频理解视觉模型（config.multimodal.videoUnderstanding）')
  }

  const meta = probeVideo(filePath, ffprobe)
  const times = computeFrameTimes({
    duration: meta.duration,
    frames,
    intervalSeconds,
    startSeconds,
    endSeconds,
  })
  if (!times.length) throw new Error('没有可抽取的时间点（请检查 startSeconds / endSeconds）')

  const batchName = (() => {
    const d = new Date()
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`
  })()
  const root = videoFramesRoot(dataDir, userId)
  const outDir = path.join(root, batchName)
  fs.mkdirSync(outDir, { recursive: true })
  pruneBatches(root)

  const extracted = extractFrames({ filePath, ffmpeg, duration: meta.duration, times, outDir, maxWidth })
  if (!extracted.length) throw new Error('抽帧失败：没有生成任何画面帧')

  const prompt = [
    `下面是从一个视频里按时间顺序均匀抽取的 ${extracted.length} 张画面帧（时间戳依次为：${extracted.map((f) => stamp(f.ts)).join('、')}）。`,
    `视频信息：时长 ${formatDuration(meta.duration)}，分辨率 ${meta.width}×${meta.height}${meta.fps ? `，${meta.fps} fps` : ''}${meta.hasAudio ? '，有音轨' : '，无音轨'}。`,
    `问题/任务：${String(question || DEFAULT_QUESTION).trim()}`,
  ].join('\n')

  const result = await understandImages(config, {
    images: extracted.map((f) => ({ buffer: f.buffer, mime: 'image/jpeg' })),
    prompt,
    capability: 'videoUnderstanding',
    model,
    timeoutMs,
  })

  return {
    meta,
    frames: extracted.map((f) => ({ ts: f.ts, label: stamp(f.ts), path: f.path })),
    analysis: result.text,
    model: result.model,
  }
}

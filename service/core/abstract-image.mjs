/**
 * 抽象沙雕图（表情包）+ 表情库。
 *
 * action：
 *   - generate（默认）：按聊天语境生成一张抽象图，存入个人表情库，默认直接作为图片消息发给用户；
 *     visibility='public' 时额外存入家庭共享库（疑似含个人信息强制私有）。生成仅主人/主会话可用。
 *   - list：搜索表情库（scope: mine 默认 / shared / all）
 *   - send：从表情库挑一张发送（scope 同上）
 *   - unshare：从共享库撤回（主人/主会话/上传者本人）
 */
import fs from 'node:fs'
import {
  saveSticker,
  listStickers,
  getSticker,
  saveSharedSticker,
  listSharedStickers,
  getSharedSticker,
  removeSharedSticker,
} from './sticker-library.mjs'
import { generateImage, isCapabilityConfigured } from './multimodal.mjs'
import { isOwnerOrMaintainer } from './tool-definition.mjs'

const STYLE_PREFIX = '一张抽象的、沙雕的、适合聊天当表情包用的图片。风格要求：夸张滑稽、表情到位、构图简单、背景干净或纯色，像随手做的网络梗图；不需要精致写实。画面内容：'

function fileStamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function buildPrompt({ scene, caption, style }) {
  const parts = [(style || STYLE_PREFIX) + (scene || '一只猫在发呆')]
  if (caption) parts.push(`图片中可以叠加醒目的粗体文字：「${caption}」，排版要清晰、字要大。`)
  return parts.join(' ')
}

function collectEntries(dataDir, userId, scope, query, limit) {
  const out = []
  if (scope === 'mine' || scope === 'all') {
    for (const e of listStickers(dataDir, userId, { query, limit })) out.push({ ...e, scope: 'mine' })
  }
  if (scope === 'shared' || scope === 'all') {
    for (const e of listSharedStickers(dataDir, { query, limit })) out.push({ ...e, scope: 'shared' })
  }
  return out.slice(0, limit)
}

function findEntry(dataDir, userId, scope, { id, query }) {
  const scopes = scope === 'all' ? ['mine', 'shared'] : [scope]
  for (const sc of scopes) {
    if (id) {
      const hit = sc === 'shared' ? getSharedSticker(dataDir, id) : getSticker(dataDir, userId, id)
      if (hit) return { entry: hit, scope: sc }
    } else {
      const list = sc === 'shared'
        ? listSharedStickers(dataDir, { query, limit: 1 })
        : listStickers(dataDir, userId, { query, limit: 1 })
      if (list.length) {
        const hit = sc === 'shared' ? getSharedSticker(dataDir, list[0].id) : getSticker(dataDir, userId, list[0].id)
        if (hit) return { entry: hit, scope: sc }
      }
    }
  }
  return null
}

async function doGenerate({ dataDir, config, role, userId, args, saveMedia }) {
  if (!isOwnerOrMaintainer(role)) throw new Error('生成图片仅限主人和主会话使用；你可以用 list / send 复用表情库')
  if (!isCapabilityConfigured(config, 'imageGeneration')) {
    throw new Error('服务端未配置图片生成能力，无法生成表情图')
  }
  const scene = String(args.scene || '').trim()
  const caption = String(args.caption || '').trim()
  if (!scene) throw new Error('generate 需要提供 scene（语境/画面描述）')

  const prompt = buildPrompt({ scene, caption, style: args.style })
  const result = await generateImage(config, {
    prompt,
    size: args.size || '1024x1024',
    model: args.model,
  })

  let sticker = null
  if (args.saveToLibrary !== false) {
    sticker = saveSticker(dataDir, userId, result.buffer, {
      caption,
      scene,
      prompt,
      tags: args.tags,
      source: 'abstract',
      ext: '.png',
    })
  }

  let shared = { ok: false, reason: '未要求共享' }
  if (args.visibility === 'public') {
    shared = saveSharedSticker(dataDir, result.buffer, {
      caption,
      scene,
      tags: args.tags,
      uploadedBy: userId,
      ext: '.png',
    })
  }

  let attachment = null
  if (args.sendToUser !== false) {
    attachment = saveMedia({
      fileName: `表情_${fileStamp()}.png`,
      buffer: result.buffer,
      mime: 'image/png',
    })
  }

  return {
    libraryId: sticker ? sticker.id : null,
    shared: shared.ok,
    ...(shared.ok ? { sharedId: shared.entry.id } : {}),
    ...(args.visibility === 'public' && !shared.ok ? { shareBlocked: shared.reason } : {}),
    sent: !!attachment,
    ...(attachment ? { fileId: attachment.id, fileName: attachment.fileName } : {}),
    model: result.model,
    prompt,
    note: attachment
      ? '表情图已生成并直接作为图片消息发给用户，不需要再调用 file.write。'
      : '表情图已生成并存入表情库，可用 send 发送。',
  }
}

function doList({ dataDir, userId, args }) {
  const scope = args.scope || 'mine'
  const limit = Math.max(1, Math.min(100, Number(args.limit) || 20))
  const items = collectEntries(dataDir, userId, scope, args.query || '', limit)
  return {
    count: items.length,
    items: items.map((e) => ({
      id: e.id,
      scope: e.scope,
      caption: e.caption,
      scene: e.scene,
      tags: e.tags,
      ...(e.uploadedBy ? { uploadedBy: e.uploadedBy } : {}),
      createdAt: e.createdAt,
    })),
  }
}

function doSend({ dataDir, userId, args, saveMedia }) {
  const scope = args.scope || 'all'
  const found = findEntry(dataDir, userId, scope, { id: args.id, query: args.query })
  if (!found) throw new Error('表情库里没有匹配的图片')
  const { entry } = found
  const buffer = fs.readFileSync(entry.path)
  const caption = entry.caption || ''
  const attachment = saveMedia({
    fileName: `表情_${caption ? caption.slice(0, 12) : entry.id}_${fileStamp()}.png`,
    buffer,
    mime: 'image/png',
  })
  return {
    id: entry.id,
    scope: found.scope,
    caption,
    scene: entry.scene,
    fileId: attachment.id,
    fileName: attachment.fileName,
    note: '表情图已直接作为图片消息发给用户。',
  }
}

function doUnshare({ dataDir, userId, role, args }) {
  if (!args.id && !args.query) throw new Error('unshare 需要提供 id 或 query')
  let entry = null
  if (args.id) {
    entry = getSharedSticker(dataDir, args.id)
  } else {
    const list = listSharedStickers(dataDir, { query: args.query, limit: 1 })
    if (list.length) entry = getSharedSticker(dataDir, list[0].id)
  }
  if (!entry) throw new Error('共享库中找不到匹配的图片')
  const r = removeSharedSticker(dataDir, entry.id, userId, role)
  if (!r.ok) throw new Error(r.reason)
  return { ok: true, id: entry.id, caption: entry.caption, note: '已从家庭共享库撤回' }
}

export async function handleAbstractImage({ dataDir, config, userId, role, args = {}, saveMedia }) {
  const action = args.action || 'generate'
  if (action === 'generate') return doGenerate({ dataDir, config, role, userId, args, saveMedia })
  if (action === 'list') return doList({ dataDir, userId, args })
  if (action === 'send') return doSend({ dataDir, userId, args, saveMedia })
  if (action === 'unshare') return doUnshare({ dataDir, userId, role, args })
  throw new Error(`未知 action：${action}`)
}

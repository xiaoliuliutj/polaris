/**
 * 用户数据路径（唯一事实源）
 *
 * data/
 *   auth/…
 *   users/<uid>/
 *     sessions/index.json
 *     sessions/default.json
 *     sessions/default.messages.jsonl
 *     memory/long-term.jsonl
 *     files/{inbox,outbox,sent,screenshots}
 *     persona.md
 *     mood.json
 *     app/{settings.json,models.json,usage/}
 *   users/<uid>/devices.json
 */
import fs from 'node:fs'
import path from 'node:path'

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function usersDir(dataDir) {
  return path.join(dataDir, 'users')
}

export function userDir(dataDir, userId) {
  return path.join(usersDir(dataDir), userId)
}

export function sessionsDir(dataDir, userId) {
  return path.join(userDir(dataDir, userId), 'sessions')
}

export function sessionsIndexFile(dataDir, userId) {
  return path.join(sessionsDir(dataDir, userId), 'index.json')
}

export function sessionMetaFile(dataDir, userId, sessionId) {
  return path.join(sessionsDir(dataDir, userId), `${sessionId}.json`)
}

export function sessionMessagesFile(dataDir, userId, sessionId) {
  return path.join(sessionsDir(dataDir, userId), `${sessionId}.messages.jsonl`)
}

export function sessionPromptFile(dataDir, userId, sessionId) {
  return path.join(sessionsDir(dataDir, userId), `${sessionId}.prompt.json`)
}

export function memoryDir(dataDir, userId) {
  return path.join(userDir(dataDir, userId), 'memory')
}

export function memoryFile(dataDir, userId) {
  return path.join(memoryDir(dataDir, userId), 'long-term.jsonl')
}

export function personaFile(dataDir, userId) {
  return path.join(userDir(dataDir, userId), 'persona.md')
}

export function moodFile(dataDir, userId) {
  return path.join(userDir(dataDir, userId), 'mood.json')
}

export function userContextFile(dataDir, userId) {
  return path.join(userDir(dataDir, userId), 'user-context.json')
}

export function cronHistoryFile(dataDir, userId) {
  return path.join(userDir(dataDir, userId), 'cron-history.md')
}

export function cronArchiveFile(dataDir, userId) {
  return path.join(userDir(dataDir, userId), 'cron-archive.jsonl')
}

export function scheduleHistoryFile(dataDir, userId) {
  return path.join(userDir(dataDir, userId), '日程历史.md')
}

export function devicesFile(dataDir, userId) {
  return path.join(userDir(dataDir, userId), 'devices.json')
}

export function filesRoot(dataDir, userId) {
  return path.join(userDir(dataDir, userId), 'files')
}

export function inboxDir(dataDir, userId) {
  return path.join(filesRoot(dataDir, userId), 'inbox')
}

export function outboxDir(dataDir, userId) {
  return path.join(filesRoot(dataDir, userId), 'outbox')
}

export function sentDir(dataDir, userId) {
  return path.join(filesRoot(dataDir, userId), 'outbox', 'sent')
}

export function screenshotsDir(dataDir, userId) {
  return path.join(filesRoot(dataDir, userId), 'screenshots')
}

export function appDir(dataDir, userId) {
  return path.join(userDir(dataDir, userId), 'app')
}

/** 用户创建的全局工具（所有用户共享使用；按创建者分目录） */
export function userToolsDir(dataDir) {
  return path.join(dataDir, 'tools')
}

export function userToolDir(dataDir, ownerId, name) {
  return path.join(userToolsDir(dataDir), ownerId, name)
}

/** 外接工具全局定义（内置定义在代码里，文件只存覆盖/新增；可能含密钥，0600） */
export function externalToolsFile(dataDir) {
  return path.join(dataDir, 'external-tools.json')
}

/** 每用户工具启用状态 + 用户工具配置/密钥（0600） */
export function toolSettingsFile(dataDir, userId) {
  return path.join(appDir(dataDir, userId), 'tools.json')
}

export function usageDir(dataDir, userId) {
  return path.join(appDir(dataDir, userId), 'usage')
}

/** 每用户笔记（tasks.md / schedule.md / <tag>.md） */
export function notesDir(dataDir, userId) {
  return path.join(userDir(dataDir, userId), 'notes')
}

/** 个人表情库（永久保留） */
export function stickerDir(dataDir, userId) {
  return path.join(userDir(dataDir, userId), 'stickers')
}

export function stickerIndexFile(dataDir, userId) {
  return path.join(stickerDir(dataDir, userId), 'index.json')
}

/** 家庭共享表情库（所有用户可读） */
export function sharedStickerDir(dataDir) {
  return path.join(dataDir, 'shared-stickers')
}

export function sharedStickerIndexFile(dataDir) {
  return path.join(sharedStickerDir(dataDir), 'index.json')
}

/** 视频理解抽帧目录（7 天 / 最近 30 批自动清理） */
export function videoFramesRoot(dataDir, userId) {
  return path.join(filesRoot(dataDir, userId), 'video-frames')
}

export function ensureUserDirs(dataDir, userId) {
  for (const dir of [
    userDir(dataDir, userId),
    sessionsDir(dataDir, userId),
    memoryDir(dataDir, userId),
    filesRoot(dataDir, userId),
    inboxDir(dataDir, userId),
    outboxDir(dataDir, userId),
    sentDir(dataDir, userId),
    screenshotsDir(dataDir, userId),
    appDir(dataDir, userId),
    usageDir(dataDir, userId),
  ]) ensureDir(dir)
}

/**
 * Polaris 认证与设备配对（初步构建）
 *
 * 存储（文件版）：
 *   data/auth/users.json          用户（密码哈希）
 *   data/auth/sessions.json       会话令牌哈希 → 用户
 *   data/auth/device-tokens.json  设备令牌哈希 → (userId, deviceId)
 *   data/auth/pairings.json       配对记录（pairId → 状态）
 *   data/users/<uid>/devices.json 每用户设备
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const SESSION_TTL_MS = 30 * 24 * 3600 * 1000
const PAIR_TTL_MS = 5 * 60 * 1000
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const MAX_PAIR_ATTEMPTS = 5

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex')
}

function scryptHash(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex')
}

function randomToken() {
  return crypto.randomBytes(32).toString('hex')
}

function randomCode(len = 8) {
  let out = ''
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]
  return out
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2))
  fs.renameSync(tmp, file)
}

export class AuthStore {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.authDir = path.join(dataDir, 'auth')
    this.usersFile = path.join(this.authDir, 'users.json')
    this.sessionsFile = path.join(this.authDir, 'sessions.json')
    this.deviceTokensFile = path.join(this.authDir, 'device-tokens.json')
    this.pairingsFile = path.join(this.authDir, 'pairings.json')
    this.invitesFile = path.join(this.authDir, 'invites.json')
    fs.mkdirSync(this.authDir, { recursive: true })
    this.users = readJson(this.usersFile, [])
    this.sessions = readJson(this.sessionsFile, {})
    this.deviceTokens = readJson(this.deviceTokensFile, {})
    this.pairings = readJson(this.pairingsFile, {})
    this.invites = readJson(this.invitesFile, {})
  }

  saveUsers() { writeJson(this.usersFile, this.users) }
  saveSessions() { writeJson(this.sessionsFile, this.sessions) }
  saveDeviceTokens() { writeJson(this.deviceTokensFile, this.deviceTokens) }
  savePairings() { writeJson(this.pairingsFile, this.pairings) }
  saveInvites() { writeJson(this.invitesFile, this.invites) }

  hasUsers() {
    return this.users.length > 0
  }

  createUser(username, password, role = 'user') {
    const name = String(username || '').trim()
    if (!name) throw new Error('用户名不能为空')
    if (String(password || '').length < 4) throw new Error('密码至少 4 位')
    if (this.users.some((u) => u.username === name)) throw new Error('用户名已存在')
    const salt = crypto.randomBytes(16).toString('hex')
    const user = {
      id: 'user_' + crypto.randomBytes(6).toString('hex'),
      username: name,
      role,
      salt,
      passwordHash: scryptHash(password, salt),
      createdAt: new Date().toISOString(),
    }
    this.users.push(user)
    this.saveUsers()
    return user
  }

  verifyUser(username, password) {
    const user = this.users.find((u) => u.username === username)
    if (!user) return null
    const hash = scryptHash(password, user.salt)
    const a = Buffer.from(hash, 'hex')
    const b = Buffer.from(user.passwordHash, 'hex')
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
    return user
  }

  createInvite(createdBy, { role = 'user', ttlHours = 24, maxUses = 1 } = {}) {
    this.cleanupInvites()
    const code = randomCode(8)
    const record = {
      codeHash: sha256(code),
      createdBy,
      role: role === 'owner' ? 'owner' : 'user',
      maxUses: Math.max(1, Math.min(Number(maxUses) || 1, 100)),
      used: 0,
      createdAt: Date.now(),
      expiresAt: Date.now() + Math.max(1, Math.min(Number(ttlHours) || 24, 24 * 30)) * 3600 * 1000,
    }
    this.invites[record.codeHash] = record
    this.saveInvites()
    return { code, role: record.role, maxUses: record.maxUses, expiresAt: new Date(record.expiresAt).toISOString() }
  }

  cleanupInvites() {
    let changed = false
    for (const [hash, invite] of Object.entries(this.invites)) {
      if (invite.expiresAt < Date.now() || invite.used >= invite.maxUses) {
        delete this.invites[hash]
        changed = true
      }
    }
    if (changed) this.saveInvites()
  }

  registerWithInvite({ code, username, password }) {
    this.cleanupInvites()
    const hash = sha256(String(code || '').trim().toUpperCase())
    const invite = this.invites[hash]
    if (!invite) throw new Error('邀请码无效或已过期')
    const user = this.createUser(username, password, invite.role)
    invite.used += 1
    if (invite.used >= invite.maxUses) delete this.invites[hash]
    this.saveInvites()
    return user
  }

  getUserByToken(token) {
    const record = this.sessions[sha256(token)]
    if (!record) return null
    if (record.expiresAt < Date.now()) {
      delete this.sessions[sha256(token)]
      this.saveSessions()
      return null
    }
    return this.users.find((u) => u.id === record.userId) || null
  }

  getUserById(id) {
    return this.users.find((u) => u.id === id) || null
  }

  createSession(userId) {
    const token = randomToken()
    this.sessions[sha256(token)] = { userId, createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS }
    this.saveSessions()
    return token
  }

  revokeSession(token) {
    delete this.sessions[sha256(token)]
    this.saveSessions()
  }

  // ---- 设备配对 ----
  createPairing({ name, platform }) {
    this.cleanupPairings()
    const pairId = crypto.randomUUID()
    const code = randomCode(8)
    this.pairings[pairId] = {
      pairId,
      codeHash: sha256(code),
      deviceName: String(name || '未命名设备').slice(0, 60),
      platform: String(platform || '').slice(0, 40),
      status: 'pending',
      userId: null,
      deviceId: null,
      deviceToken: null,
      attempts: 0,
      createdAt: Date.now(),
      expiresAt: Date.now() + PAIR_TTL_MS,
    }
    this.savePairings()
    return { pairId, code, expiresInSec: Math.round(PAIR_TTL_MS / 1000) }
  }

  cleanupPairings() {
    let changed = false
    for (const [pairId, p] of Object.entries(this.pairings)) {
      if (p.status === 'pending' && p.expiresAt < Date.now()) {
        delete this.pairings[pairId]
        changed = true
      }
    }
    if (changed) this.savePairings()
  }

  claimPairing(code, userId) {
    this.cleanupPairings()
    const codeHash = sha256(String(code || '').trim().toUpperCase())
    const entry = Object.entries(this.pairings).find(([, p]) => p.status === 'pending' && p.codeHash === codeHash)
    if (!entry) return { ok: false, error: '配对码无效或已过期' }
    const [pairId, p] = entry
    p.attempts = 0
    const deviceId = 'dev_' + crypto.randomBytes(4).toString('hex')
    const deviceToken = randomToken()
    p.status = 'approved'
    p.userId = userId
    p.deviceId = deviceId
    p.deviceToken = deviceToken
    this.savePairings()

    // 设备令牌索引
    this.deviceTokens[sha256(deviceToken)] = { userId, deviceId, createdAt: Date.now() }
    this.saveDeviceTokens()

    // 每用户设备表
    const devicesFile = path.join(this.dataDir, 'users', userId, 'devices.json')
    const devices = readJson(devicesFile, {})
    devices[deviceId] = {
      id: deviceId,
      name: p.deviceName,
      platform: p.platform,
      pairedAt: new Date().toISOString(),
      lastSeen: null,
    }
    writeJson(devicesFile, devices)

    return { ok: true, pairId, deviceId, deviceName: p.deviceName }
  }

  getPairingStatus(pairId) {
    this.cleanupPairings()
    const p = this.pairings[pairId]
    if (!p) return { status: 'expired' }
    if (p.status === 'pending') return { status: 'pending', name: p.deviceName, expiresInSec: Math.max(0, Math.round((p.expiresAt - Date.now()) / 1000)) }
    if (p.status === 'approved') {
      // 设备只能取一次令牌
      const result = { status: 'approved', userId: p.userId, deviceId: p.deviceId, deviceToken: p.deviceToken }
      p.status = 'consumed'
      p.deviceToken = null
      this.savePairings()
      return result
    }
    return { status: p.status }
  }

  findDeviceByToken(token) {
    const record = this.deviceTokens[sha256(token)]
    if (!record) return null
    return { userId: record.userId, deviceId: record.deviceId }
  }

  revokeDevice(userId, deviceId) {
    const devicesFile = path.join(this.dataDir, 'users', userId, 'devices.json')
    const devices = readJson(devicesFile, {})
    if (!devices[deviceId]) return false
    delete devices[deviceId]
    writeJson(devicesFile, devices)
    for (const [hash, rec] of Object.entries(this.deviceTokens)) {
      if (rec.userId === userId && rec.deviceId === deviceId) {
        delete this.deviceTokens[hash]
      }
    }
    this.saveDeviceTokens()
    return true
  }

  listDevices(userId) {
    const devicesFile = path.join(this.dataDir, 'users', userId, 'devices.json')
    return Object.values(readJson(devicesFile, {}))
  }

  touchDevice(userId, deviceId) {
    const devicesFile = path.join(this.dataDir, 'users', userId, 'devices.json')
    const devices = readJson(devicesFile, {})
    if (!devices[deviceId]) return
    devices[deviceId].lastSeen = new Date().toISOString()
    writeJson(devicesFile, devices)
  }
}

/**
 * 端到端冒烟：启动独立 service（mock 模型）→ setup → 聊天 → 历史 → 记忆。
 * 不依赖真实模型 Key，不依赖 Tianji。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 17880
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-smoke-'))
const configFile = path.join(tmp, 'polaris.config.json')
const baseConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'polaris.config.json'), 'utf8'))
baseConfig.server.port = PORT
baseConfig.paths.dataDir = path.join(tmp, 'data')
baseConfig.paths.logsDir = path.join(tmp, 'logs')
baseConfig.paths.releasesDir = path.join(tmp, 'releases')
fs.writeFileSync(configFile, JSON.stringify(baseConfig, null, 2))

const child = spawn(process.execPath, [path.join(ROOT, 'service', 'index.mjs')], {
  cwd: ROOT,
  env: { ...process.env, POLARIS_CONFIG: configFile },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
})
let logs = ''
child.stdout.on('data', (d) => { logs += d })
child.stderr.on('data', (d) => { logs += d })

const base = `http://127.0.0.1:${PORT}`
let passed = 0
let failed = 0

function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

async function api(pathname, { method = 'GET', body, token } = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => ({}))
  return { status: res.status, json }
}

async function waitHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await api('/health')
      if (r.json.ok) return true
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  return false
}

try {
  check('service 启动', await waitHealth(), logs.slice(-500))

  const home = await fetch(base + '/')
  const homeText = await home.text()
  check('Web 控制台可访问', home.status === 200 && homeText.includes('Polaris'))
  const webJs = await fetch(base + '/app.js')
  check('Web 脚本可访问', webJs.status === 200)

  const setup = await api('/api/setup', { method: 'POST', body: { username: 'owner', password: 'test1234' } })
  check('setup 创建 owner', setup.json.ok && setup.json.data?.token, JSON.stringify(setup.json))
  const token = setup.json.data.token

  const me = await api('/api/me', { token })
  check('me 返回 owner', me.json.ok && me.json.data.user.role === 'owner')

  const schemaFile = path.join(tmp, 'data', 'schema.json')
  const schema = fs.existsSync(schemaFile) ? JSON.parse(fs.readFileSync(schemaFile, 'utf8')) : null
  check('数据 schemaVersion 已写入', schema?.schemaVersion === 1, JSON.stringify(schema))

  const invite = await api('/api/invites', { method: 'POST', token, body: { role: 'user', ttlHours: 1 } })
  check('owner 创建邀请码', invite.json.ok && invite.json.data.invite.code)
  const registered = await api('/api/register', {
    method: 'POST',
    body: { code: invite.json.data.invite.code, username: 'member1', password: 'test1234' },
  })
  check('邀请码注册普通用户', registered.json.ok && registered.json.data.user.role === 'user')
  const forbiddenInvite = await api('/api/invites', {
    method: 'POST',
    token: registered.json.data.token,
    body: { role: 'user' },
  })
  check('普通用户不能创建邀请', !forbiddenInvite.json.ok && forbiddenInvite.status === 403)

  const chat = await api('/api/session/send', {
    method: 'POST',
    token,
    body: { text: '你好，Polaris' },
  })
  check('聊天回合完成', chat.json.ok === true && chat.json.message?.type === 'assistant', JSON.stringify(chat.json).slice(0, 500))

  const history = await api('/api/session/history?limit=20', { token })
  const msgs = history.json.data?.messages || []
  check('历史包含用户与助手', msgs.some((m) => m.type === 'user') && msgs.some((m) => m.type === 'assistant'))

  const usage = await api('/api/usage', { token })
  check('用量已记账', (usage.json.data?.total?.turns || 0) >= 1, JSON.stringify(usage.json).slice(0, 300))

  const memAdd = await api('/api/memory', { method: 'POST', token, body: { type: 'fact', content: '冒烟测试写入' } })
  check('写入记忆', memAdd.json.ok && memAdd.json.data?.id)
  const memList = await api('/api/memory', { token })
  check('读取记忆', (memList.json.data?.items || []).some((m) => m.content === '冒烟测试写入'))

  const toolChat = await api('/api/session/send', {
    method: 'POST',
    token,
    body: { text: '[tool:echo] ping' },
  })
  check('工具失败后回合仍收尾', toolChat.json.ok === true && toolChat.json.message?.type === 'assistant')

  console.log(`\n结果：${passed} passed, ${failed} failed`)
  if (failed) {
    console.log('\n--- service log ---\n' + logs.slice(-2000))
    process.exitCode = 1
  }
} catch (err) {
  console.error('冒烟异常：', err)
  console.log(logs.slice(-2000))
  process.exitCode = 1
} finally {
  child.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 500))
  try { child.kill('SIGKILL') } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

/**
 * 文件通道冒烟：上传 → 列表 → 下载；Agent 生成 outbox 文件。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 17884
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-files-'))
const configFile = path.join(tmp, 'polaris.config.json')
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'polaris.config.json'), 'utf8'))
config.server.port = PORT
config.paths.dataDir = path.join(tmp, 'data')
config.paths.logsDir = path.join(tmp, 'logs')
config.paths.releasesDir = path.join(tmp, 'releases')
fs.writeFileSync(configFile, JSON.stringify(config, null, 2))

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
async function api(pathname, { method = 'GET', body, token, raw, headers = {} } = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: raw || (body ? JSON.stringify(body) : undefined),
  })
  const type = res.headers.get('content-type') || ''
  const json = type.includes('application/json') ? await res.json().catch(() => ({})) : null
  return { status: res.status, json, res }
}
async function waitFor(fn, ms = 15000, interval = 300) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, interval))
  }
  return false
}

try {
  check('service 启动', await waitFor(async () => {
    try { return (await api('/health')).json.ok } catch { return false }
  }, 15000), logs.slice(-500))

  const setup = await api('/api/setup', { method: 'POST', body: { username: 'owner', password: 'test1234' } })
  const token = setup.json.data.token

  const content = 'hello file channel'
  const upload = await api('/api/files', {
    method: 'POST',
    token,
    raw: Buffer.from(content),
    headers: {
      'x-file-name': encodeURIComponent('测试.txt'),
      'x-file-kind': 'text',
      'content-type': 'text/plain',
    },
  })
  check('上传文件', upload.json.ok && upload.json.data.file.id, JSON.stringify(upload.json))

  const list = await api('/api/files', { token })
  check('文件列表', (list.json.data?.files || []).some((f) => f.name === '测试.txt'))

  const fileId = upload.json.data.file.id
  const download = await api(`/api/files/${fileId}/download`, { token })
  const got = await download.res.text()
  check('下载内容一致', download.status === 200 && got === content, got)

  const chat = await api('/api/session/send', {
    method: 'POST',
    token,
    body: { text: '[tool:file.write] 这是 Agent 生成的文件' },
  })
  check('Agent 生成文件回合完成', chat.json.ok === true, JSON.stringify(chat.json).slice(0, 500))

  const outbox = await api('/api/files?box=outbox', { token })
  check('outbox 有生成文件', (outbox.json.data?.files || []).some((f) => f.name === 'note.md'))
  const generated = (outbox.json.data?.files || []).find((f) => f.name === 'note.md')
  const archive = generated
    ? await api(`/api/files/${generated.id}/archive`, { method: 'POST', token })
    : { status: 0, json: {} }
  check('归档 outbox 文件', !!generated && archive.status === 200 && archive.json?.ok === true, JSON.stringify(archive.json))
  const sent = await api('/api/files?box=sent', { token })
  const archived = (sent.json.data?.files || []).find((f) => f.id === generated?.id)
  const sentDownload = archived ? await api(`/api/files/${archived.id}/download`, { token }) : { status: 0, res: { text: async () => '' } }
  const sentContent = await sentDownload.res.text()
  check('归档后 sent 文件仍可下载', !!archived && sentDownload.status === 200 && sentContent.includes('这是 Agent 生成的文件'), sentContent.slice(0, 120))

  console.log(`\n结果：${passed} passed, ${failed} failed`)
  if (failed) {
    console.log(logs.slice(-3000))
    process.exitCode = 1
  }
} catch (err) {
  console.error('冒烟异常：', err)
  console.log(logs.slice(-3000))
  process.exitCode = 1
} finally {
  child.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 600))
  try { child.kill('SIGKILL') } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

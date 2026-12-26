/**
 * 邮箱读取工具（IMAP）：list / search / read / setup（163 邮箱等）
 *
 * 配置来源：每用户工具配置 data/users/<uid>/app/tools.json 的 email（settings 页可配 / action=setup），
 * 或环境变量 POLARIS_EMAIL_USER / POLARIS_EMAIL_PASS。
 */
import { ImapFlow } from 'imapflow'
import { simpleParser } from 'mailparser'
import { getToolConfig, getToolSecrets, setToolConfig, setToolSecret } from './tool-settings.mjs'

export function resolveEmailConfig(dataDir, userId, env = process.env) {
  const cfg = { ...getToolConfig(dataDir, userId, 'email'), ...getToolSecrets(dataDir, userId, 'email') }
  const email = String(cfg.email || env.POLARIS_EMAIL_USER || '').trim()
  const password = String(cfg.password || env.POLARIS_EMAIL_PASS || '').trim()
  if (!email || !password) return null
  return {
    email,
    password,
    imapHost: String(cfg.imapHost || 'imap.163.com'),
    imapPort: Number(cfg.imapPort) || 993,
    smtpHost: String(cfg.smtpHost || 'smtp.163.com'),
    smtpPort: Number(cfg.smtpPort) || 465,
  }
}

function fmtAddress(list) {
  if (!Array.isArray(list)) return ''
  return list.map((a) => (a.name ? `${a.name}<${a.address}>` : a.address)).filter(Boolean).join(', ')
}

function fmtDate(value) {
  if (!value) return ''
  try { return new Date(value).toLocaleString('zh-CN', { hour12: false }) } catch { return String(value) }
}

async function withClient(cfg, fn) {
  const client = new ImapFlow({
    host: cfg.imapHost,
    port: cfg.imapPort,
    secure: true,
    auth: { user: cfg.email, pass: cfg.password },
    logger: false,
    clientInfo: { name: 'Polaris', version: '1.0.0', vendor: 'Polaris' },
  })
  await client.connect()
  try {
    return await fn(client)
  } finally {
    try { await client.logout() } catch {}
  }
}

async function doList(client, args) {
  const folder = args.folder || 'INBOX'
  const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50)
  const mailbox = await client.mailboxOpen(folder)
  if (!mailbox.exists) return `${folder} 文件夹是空的`
  const start = Math.max(1, mailbox.exists - limit + 1)
  const lines = [`${folder} 共 ${mailbox.exists} 封，最近 ${Math.min(limit, mailbox.exists)} 封：`]
  for await (const msg of client.fetch(`${start}:*`, { envelope: true, flags: true })) {
    const unseen = msg.flags && msg.flags.has('\\Seen') ? '' : ' [未读]'
    lines.push(`- #${msg.seq} uid=${msg.uid} ${msg.envelope.subject || '(无主题)'} | ${fmtAddress(msg.envelope.from)} | ${fmtDate(msg.envelope.date)}${unseen}`)
  }
  return lines.join('\n')
}

async function doSearch(client, args) {
  const folder = args.folder || 'INBOX'
  await client.mailboxOpen(folder)
  const query = {}
  if (args.subject) query.subject = args.subject
  if (args.from) query.from = args.from
  if (args.text) query.text = args.text
  if (args.since) query.since = new Date(args.since)
  if (!Object.keys(query).length) throw new Error('search 至少需要 subject / from / text / since 其中一个')
  const uids = await client.search(query, { uid: true })
  if (!Array.isArray(uids) || !uids.length) return '没有找到匹配的邮件'
  const limit = Math.min(Number(args.limit) || 10, 30)
  const selected = uids.slice(-limit)
  const lines = [`匹配 ${uids.length} 封，展示最近 ${selected.length} 封：`]
  for await (const msg of client.fetch(selected, { envelope: true, flags: true }, { uid: true })) {
    const unseen = msg.flags && msg.flags.has('\\Seen') ? '' : ' [未读]'
    lines.push(`- uid=${msg.uid} ${msg.envelope.subject || '(无主题)'} | ${fmtAddress(msg.envelope.from)} | ${fmtDate(msg.envelope.date)}${unseen}`)
  }
  return lines.join('\n')
}

async function doRead(client, args) {
  if (!args.uid) throw new Error('read 需要 uid 参数（从 list/search 结果里取）')
  const folder = args.folder || 'INBOX'
  await client.mailboxOpen(folder)
  const uid = Number(args.uid)
  const message = await client.fetchOne(uid, { source: true, envelope: true }, { uid: true })
  if (!message || !message.source) return `找不到 uid=${uid} 的邮件`
  const parsed = await simpleParser(message.source)
  const body = (parsed.text || '').replace(/\r\n/g, '\n').trim()
  const lines = [
    `主题：${parsed.subject || '(无主题)'}`,
    `发件人：${parsed.from ? parsed.from.text : ''}`,
    `收件人：${parsed.to ? parsed.to.text : ''}`,
    `时间：${fmtDate(parsed.date)}`,
  ]
  if (Array.isArray(parsed.attachments) && parsed.attachments.length) {
    lines.push(`附件：${parsed.attachments.map((a) => a.filename || '未命名').join('、')}`)
  }
  lines.push('---')
  lines.push(body.slice(0, 6000) || '(邮件正文为空)')
  return lines.join('\n')
}

export async function handleEmail({ dataDir, userId, args = {} } = {}) {
  const action = String(args.action || '')
  if (action === 'setup') {
    const email = String(args.email || '').trim()
    const password = String(args.password || '').trim()
    if (!email || !password) throw new Error('setup 需要 email（邮箱地址）和 password（IMAP 授权码）')
    const config = { email }
    if (args.imapHost) config.imapHost = String(args.imapHost)
    if (args.smtpHost) config.smtpHost = String(args.smtpHost)
    if (args.imapPort) config.imapPort = Number(args.imapPort) || undefined
    if (args.smtpPort) config.smtpPort = Number(args.smtpPort) || undefined
    setToolConfig(dataDir, userId, 'email', config)
    setToolSecret(dataDir, userId, 'email', 'password', password)
    try {
      const cfg = resolveEmailConfig(dataDir, userId)
      const count = await withClient(cfg, async (client) => {
        const mailbox = await client.mailboxOpen('INBOX')
        return mailbox.exists
      })
      return `✅ 邮箱 ${email} 配置成功，连接验证通过（收件箱 ${count} 封）。`
    } catch (err) {
      return `⚠️ 配置已保存，但连接验证失败：${err.message}。请检查授权码是否正确、IMAP 服务是否已开启。`
    }
  }

  const cfg = resolveEmailConfig(dataDir, userId)
  if (!cfg) {
    throw new Error('邮箱未配置：请提供邮箱地址和 IMAP 授权码，在设置页的工具配置里填写，或调用本工具 action=setup 配置（163 邮箱：网页版设置 → POP3/SMTP/IMAP → 开启 IMAP 并生成授权码）')
  }
  return withClient(cfg, async (client) => {
    if (action === 'list') return doList(client, args)
    if (action === 'search') return doSearch(client, args)
    if (action === 'read') return doRead(client, args)
    throw new Error(`未知 action：${action || '（空）'}；可用：setup / list / search / read`)
  })
}

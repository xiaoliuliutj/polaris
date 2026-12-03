/* Polaris PC Web 控制台（零依赖） */
'use strict'

const $ = (sel) => document.querySelector(sel)
const state = {
  server: localStorage.getItem('polaris.server') || location.origin,
  token: localStorage.getItem('polaris.token') || '',
  username: localStorage.getItem('polaris.username') || '',
  ws: null,
  connected: false,
  reconnectTimer: null,
  messages: [],
  pendingAssistant: null,
  tasks: [],
  schedules: [],
  approvals: [],
  view: 'chat',
  setupMode: false,
}

function esc(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function md(text) {
  const blocks = []
  let html = esc(text).replace(/```([\s\S]*?)```/g, (_, code) => {
    blocks.push(code)
    return `\u0000${blocks.length - 1}\u0000`
  })
  html = html
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br>')
  return html.replace(/\u0000(\d+)\u0000/g, (_, i) => `<pre><code>${blocks[Number(i)]}</code></pre>`)
}

function toast(text, ms = 3200) {
  const el = $('#toast')
  el.textContent = text
  el.classList.remove('hidden')
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => el.classList.add('hidden'), ms)
}

async function api(path, options = {}) {
  const headers = { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) }
  if (state.token) headers.authorization = `Bearer ${state.token}`
  const res = await fetch(state.server.replace(/\/$/, '') + path, {
    method: options.method || 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  })
  let json = null
  try { json = await res.json() } catch {}
  if (!res.ok || json?.ok === false) {
    throw new Error(json?.error?.message || `HTTP ${res.status}`)
  }
  return json?.data ?? json
}

/* ---------------- 登录 ---------------- */
function showLogin() {
  $('#app').classList.add('hidden')
  $('#login').classList.remove('hidden')
  $('#login-server').value = state.server
  $('#login-username').value = state.username
  $('#login-password').value = ''
  $('#login-error').textContent = ''
}

function showApp() {
  $('#login').classList.add('hidden')
  $('#app').classList.remove('hidden')
  setView('chat')
}

function setSetupMode(on) {
  state.setupMode = on
  $('#login-btn').textContent = on ? '初始化并登录' : '登录'
  $('#setup-btn').textContent = on ? '返回登录' : '首次使用？初始化 owner'
}

async function doLogin() {
  const server = $('#login-server').value.trim().replace(/\/$/, '') || location.origin
  const username = $('#login-username').value.trim()
  const password = $('#login-password').value
  if (!username || !password) {
    $('#login-error').textContent = '请填写账号和密码'
    return
  }
  $('#login-btn').disabled = true
  $('#login-error').textContent = ''
  try {
    const path = state.setupMode ? '/api/setup' : '/api/login'
    const res = await fetch(server + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok || !json.ok) throw new Error(json?.error?.message || '登录失败')
    state.server = server
    state.token = json.data.token
    state.username = json.data.user.username
    localStorage.setItem('polaris.server', state.server)
    localStorage.setItem('polaris.token', state.token)
    localStorage.setItem('polaris.username', state.username)
    showApp()
    connect()
  } catch (err) {
    $('#login-error').textContent = err.message
  } finally {
    $('#login-btn').disabled = false
  }
}

function logout() {
  if (state.ws) {
    state.ws.onclose = null
    state.ws.close()
    state.ws = null
  }
  state.token = ''
  state.connected = false
  state.messages = []
  state.pendingAssistant = null
  localStorage.removeItem('polaris.token')
  showLogin()
}

/* ---------------- WebSocket ---------------- */
function setConn(text, cls) {
  const el = $('#conn-state')
  el.textContent = text
  el.className = 'conn ' + (cls || '')
}

function connect() {
  if (!state.token || state.ws) return
  const url = state.server.replace(/^http/, 'ws') + '/ws/client'
  setConn('连接中…', '')
  const ws = new WebSocket(url)
  state.ws = ws

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'auth', token: state.token }))
  }
  ws.onmessage = (ev) => {
    let msg
    try { msg = JSON.parse(ev.data) } catch { return }
    handleEvent(msg)
  }
  ws.onerror = () => {}
  ws.onclose = () => {
    state.ws = null
    state.connected = false
    setConn('已断开，重连中…', 'bad')
    if (!state.token) return
    clearTimeout(state.reconnectTimer)
    state.reconnectTimer = setTimeout(connect, 2000)
  }
}

function sendJson(obj) {
  if (!state.ws || state.ws.readyState !== 1) {
    toast('连接尚未建立')
    return false
  }
  state.ws.send(JSON.stringify(obj))
  return true
}

function handleEvent(msg) {
  switch (msg.type) {
    case 'auth_ok':
      state.connected = true
      setConn('已连接天枢', 'ok')
      sendJson({ type: 'client_hello', clientId: 'polaris-web' })
      break
    case 'session.current': {
      state.messages = (msg.messages || [])
        .filter((m) => ['user', 'assistant', 'tool', 'system'].includes(m.type))
        .map((m) => ({ id: m.id, seq: m.seq, role: m.type, text: m.text, pending: false }))
      state.pendingAssistant = null
      renderMessages()
      break
    }
    case 'text.delta': {
      if (!state.pendingAssistant) {
        state.pendingAssistant = { id: 'pending-' + Date.now(), role: 'assistant', text: '', pending: true }
        state.messages.push(state.pendingAssistant)
      }
      state.pendingAssistant.text += msg.text || ''
      renderMessages()
      break
    }
    case 'tool.call':
      state.messages.push({ id: 'tool-' + Date.now(), role: 'tool', text: `调用工具：${msg.name}` })
      renderMessages()
      break
    case 'tool.result':
      state.messages.push({
        id: 'tool-' + Date.now(),
        role: 'tool',
        text: msg.ok ? `工具完成：${String(msg.summary || '').slice(0, 300)}` : `工具失败：${msg.error?.message || ''}`,
      })
      renderMessages()
      break
    case 'turn.finished':
      if (state.pendingAssistant) state.pendingAssistant.pending = false
      state.pendingAssistant = null
      renderMessages()
      loadApprovals()
      break
    case 'turn.failed':
      if (state.pendingAssistant) state.pendingAssistant.pending = false
      state.pendingAssistant = null
      state.messages.push({ id: 'sys-' + Date.now(), role: 'system', text: `回合失败：${msg.error?.code || ''} ${msg.error?.message || ''}` })
      renderMessages()
      break
    case 'approval.request':
      loadApprovals()
      toast(`需要审批：${msg.approval?.tool || '工具'}`)
      break
    case 'delivery':
      toast(msg.delivery?.content || '收到新消息')
      break
    case 'device_list':
      $('#device-count').textContent = `设备：${(msg.devices || []).filter((d) => d.online).length}`
      break
    case 'error':
      toast(msg.error?.message || '发生错误')
      break
  }
}

/* ---------------- 会话 ---------------- */
function renderMessages() {
  const box = $('#messages')
  box.innerHTML = state.messages.map((m) => {
    const roleClass = m.role === 'user' ? 'user' : m.role === 'assistant' ? 'assistant' : m.role
    const roleName = m.role === 'user' ? '你' : m.role === 'assistant' ? 'Polaris' : m.role === 'tool' ? '工具' : '系统'
    return `<div class="msg ${roleClass}${m.pending ? ' pending' : ''}"><span class="role">${roleName}</span>${md(m.text)}</div>`
  }).join('')
  box.scrollTop = box.scrollHeight
}

function sendChat(text) {
  const value = String(text || '').trim()
  if (!value) return
  const messageId = crypto.randomUUID()
  state.messages.push({ id: messageId, role: 'user', text: value })
  state.pendingAssistant = null
  renderMessages()
  sendJson({
    type: 'chat.send',
    requestId: crypto.randomUUID(),
    messageId,
    text: value,
    sourceDevice: 'polaris-web',
  })
}

/* ---------------- 任务 ---------------- */
async function loadTasks() {
  try {
    const data = await api('/api/tasks')
    state.tasks = data.tasks || []
    renderTasks()
  } catch (err) { toast(err.message) }
}

function renderTasks() {
  const box = $('#task-list')
  if (!state.tasks.length) {
    box.innerHTML = '<div class="empty">还没有任务。</div>'
    return
  }
  box.innerHTML = state.tasks.map((t) => `
    <div class="card">
      <div>
        <div class="card-title">${esc(t.prompt)}</div>
        <div class="card-meta"><span class="chip ${t.status === 'completed' ? 'ok' : t.status === 'failed' ? 'bad' : ''}">${esc(t.status)}</span>${esc(t.createdAt || '')}</div>
      </div>
      <div class="card-actions">
        ${['queued', 'running'].includes(t.status) ? `<button class="small-btn danger" data-task-cancel="${esc(t.taskId)}">取消</button>` : ''}
      </div>
    </div>`).join('')
  box.querySelectorAll('[data-task-cancel]').forEach((btn) => {
    btn.onclick = async () => {
      try { await api(`/api/tasks/${encodeURIComponent(btn.dataset.taskCancel)}/cancel`, { method: 'POST', body: {} }); loadTasks() }
      catch (err) { toast(err.message) }
    }
  })
}

/* ---------------- 日程 ---------------- */
async function loadSchedules() {
  try {
    const data = await api('/api/schedules')
    state.schedules = data.schedules || []
    renderSchedules()
  } catch (err) { toast(err.message) }
}

function renderSchedules() {
  const box = $('#schedule-list')
  if (!state.schedules.length) {
    box.innerHTML = '<div class="empty">还没有日程。</div>'
    return
  }
  box.innerHTML = state.schedules.map((s) => `
    <div class="card">
      <div>
        <div class="card-title">${esc(s.title)}</div>
        <div class="card-meta"><span class="chip ${s.status === 'done' ? 'ok' : ''}">${esc(s.status)}</span>${esc(new Date(s.startAt).toLocaleString())}${s.notes ? ' · ' + esc(s.notes) : ''}</div>
      </div>
      <div class="card-actions">
        <button class="small-btn" data-sch-done="${esc(s.id)}">完成</button>
        <button class="small-btn danger" data-sch-cancel="${esc(s.id)}">取消</button>
      </div>
    </div>`).join('')
  box.querySelectorAll('[data-sch-done]').forEach((btn) => {
    btn.onclick = async () => {
      try { await api(`/api/schedules/${encodeURIComponent(btn.dataset.schDone)}/done`, { method: 'POST', body: {} }); loadSchedules() }
      catch (err) { toast(err.message) }
    }
  })
  box.querySelectorAll('[data-sch-cancel]').forEach((btn) => {
    btn.onclick = async () => {
      try { await api(`/api/schedules/${encodeURIComponent(btn.dataset.schCancel)}/cancel`, { method: 'POST', body: {} }); loadSchedules() }
      catch (err) { toast(err.message) }
    }
  })
}

/* ---------------- 文件 ---------------- */
async function loadFiles() {
  try {
    const data = await api('/api/files')
    renderFiles(data.files || [])
  } catch (err) { toast(err.message) }
}

function renderFiles(files) {
  const box = $('#file-list')
  if (!files.length) {
    box.innerHTML = '<div class="empty">还没有文件。</div>'
    return
  }
  box.innerHTML = files.map((f) => `
    <div class="card">
      <div>
        <div class="card-title">${esc(f.name)}</div>
        <div class="card-meta"><span class="chip">${esc(f.box)}</span>${(f.size / 1024).toFixed(1)} KB · ${esc(f.createdAt || '')}</div>
      </div>
      <div class="card-actions">
        <a class="small-btn" href="${esc(state.server)}/api/files/${encodeURIComponent(f.id)}/download?token=${encodeURIComponent(state.token)}" target="_blank" rel="noopener">下载</a>
      </div>
    </div>`).join('')
}

async function uploadSelectedFiles() {
  const input = $('#file-input')
  const files = Array.from(input.files || [])
  if (!files.length) { toast('先选择文件'); return }
  for (const file of files) {
    const res = await fetch(state.server.replace(/\/$/, '') + '/api/files', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${state.token}`,
        'x-file-name': encodeURIComponent(file.name),
        'x-file-kind': 'upload',
        'content-type': file.type || 'application/octet-stream',
      },
      body: file,
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok || !json.ok) toast(json?.error?.message || `上传失败：${file.name}`)
  }
  input.value = ''
  loadFiles()
  toast('上传完成')
}

/* ---------------- 审批 ---------------- */
async function loadApprovals() {
  try {
    const data = await api('/api/approvals')
    state.approvals = data.approvals || []
    renderApprovals()
  } catch (err) { /* 未登录时忽略 */ }
}

function renderApprovals() {
  const badge = $('#approval-badge')
  if (state.approvals.length) {
    badge.textContent = String(state.approvals.length)
    badge.classList.remove('hidden')
  } else {
    badge.classList.add('hidden')
  }
  const box = $('#approval-list')
  if (!state.approvals.length) {
    box.innerHTML = '<div class="empty">没有待审批的操作。</div>'
    return
  }
  box.innerHTML = state.approvals.map((a) => `
    <div class="card">
      <div>
        <div class="card-title">${esc(a.tool)}</div>
        <div class="card-meta">${esc(JSON.stringify(a.args || {}).slice(0, 400))}</div>
      </div>
      <div class="card-actions">
        <button class="small-btn" data-apr-ok="${esc(a.approvalId)}">允许</button>
        <button class="small-btn danger" data-apr-no="${esc(a.approvalId)}">拒绝</button>
      </div>
    </div>`).join('')
  box.querySelectorAll('[data-apr-ok]').forEach((btn) => {
    btn.onclick = () => decideApproval(btn.dataset.aprOk, true)
  })
  box.querySelectorAll('[data-apr-no]').forEach((btn) => {
    btn.onclick = () => decideApproval(btn.dataset.aprNo, false)
  })
}

async function decideApproval(id, approve) {
  try {
    await api(`/api/approvals/${encodeURIComponent(id)}/decision`, { method: 'POST', body: { approve } })
    loadApprovals()
  } catch (err) { toast(err.message) }
}

/* ---------------- 视图切换 ---------------- */
function setView(view) {
  state.view = view
  document.querySelectorAll('.view').forEach((el) => el.classList.toggle('active', el.id === `view-${view}`))
  document.querySelectorAll('.nav').forEach((el) => el.classList.toggle('active', el.dataset.view === view))
  if (view === 'tasks') loadTasks()
  if (view === 'schedules') loadSchedules()
  if (view === 'files') loadFiles()
  if (view === 'approvals') loadApprovals()
  if (view === 'chat') setTimeout(() => $('#messages').scrollTop = $('#messages').scrollHeight, 0)
}

/* ---------------- 绑定 ---------------- */
$('#login-btn').onclick = doLogin
$('#setup-btn').onclick = () => setSetupMode(!state.setupMode)
$('#logout-btn').onclick = logout
$('#login-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin() })

document.querySelectorAll('.nav').forEach((btn) => {
  btn.onclick = () => setView(btn.dataset.view)
})

$('#composer').addEventListener('submit', (e) => {
  e.preventDefault()
  const input = $('#input')
  sendChat(input.value)
  input.value = ''
  input.style.height = 'auto'
})

$('#input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    $('#composer').requestSubmit()
  }
})
$('#input').addEventListener('input', (e) => {
  e.target.style.height = 'auto'
  e.target.style.height = Math.min(e.target.scrollHeight, 160) + 'px'
})

$('#task-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const prompt = $('#task-prompt').value.trim()
  if (!prompt) return
  try {
    await api('/api/tasks', { method: 'POST', body: { prompt } })
    $('#task-prompt').value = ''
    loadTasks()
    toast('任务已创建')
  } catch (err) { toast(err.message) }
})

$('#file-upload').onclick = uploadSelectedFiles

$('#schedule-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const title = $('#schedule-title').value.trim()
  const start = $('#schedule-start').value
  if (!title || !start) { toast('请填写标题和时间'); return }
  try {
    await api('/api/schedules', {
      method: 'POST',
      body: {
        title,
        startAt: new Date(start).toISOString(),
        remindBeforeMinutes: Number($('#schedule-remind').value) || 0,
      },
    })
    $('#schedule-title').value = ''
    $('#schedule-start').value = ''
    $('#schedule-remind').value = ''
    loadSchedules()
    toast('日程已添加')
  } catch (err) { toast(err.message) }
})

/* ---------------- 启动 ---------------- */
if (state.token) {
  showApp()
  connect()
  loadApprovals()
} else {
  showLogin()
}

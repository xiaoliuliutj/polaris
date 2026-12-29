/* Jarvis App 管理台 —— 会话 / 工具 / 用量 / 设置 */
(function () {
  'use strict'

  const KEYS = {
    url: 'jarvis.app.url',
    token: 'jarvis.app.token',
    ownerToken: 'jarvis.app.ownerToken',
    device: 'jarvis.app.device',
    notify: 'jarvis.app.notify',
    outbox: 'jarvis.app.outbox',
    localFiles: 'jarvis.app.localFiles',
    sessionCache: 'jarvis.app.sessionCache.v1',
    usageCache: 'jarvis.app.usageCache.v1',
    usagePresets: 'jarvis.app.usagePresets.v1',
    minimizedFiles: 'jarvis.app.minimizedFiles.v1',
  }
  const MAX_ATTACHMENTS = 3
  const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

  const $ = id => document.getElementById(id)

  const state = {
    url: '',
    token: '',
    ownerToken: '',
    device: '',
    clientId: '',
    sessionId: '',
    syncCursor: 0,
    oldestSeq: 0,
    hasMore: false,
    loadingOlder: false,
    unread: 0,
    ws: null,
    retry: 0,
    authFailed: false,
    connectionStatus: '',
    attachments: [],
    messages: [],
    runStatus: { timer: null, since: 0, text: '', raw: null },
    subagentActive: new Set(),
    persona: { loaded: false, content: '', statusStyle: 'auto', statusSuffix: '', presets: [] },
    wsSeen: new Set(),
    tab: 'chat',
    tools: [],
    toolQuery: '',
    toolScope: 'all',
    toolDetail: null,
    expandedToolId: null,
    models: [],
    settings: null,
    me: null,
    usageGranularity: 'today',
    usageFrom: todayKey(),
    usageTo: todayKey(),
    usageSummary: null,
    usageError: '',
    usagePricing: null,
    usageDetailsOpen: false,
    usageMessageOpen: {},
    usageMessageCalls: {},
    usageMessages: [],
    usageMessagesLoaded: false,
    usageMessagesLoading: false,
    usageMessagesMore: false,
    usageMessagesBefore: null,
    usageMessagesError: '',
    usageMessageTotal: 0,
    usageRequestKey: '',
    usageFetchedAt: 0,
    tasks: null,
    tasksLoading: false,
    editScheduleId: '',
    editCronId: '',
    archiveCronId: '',
    context: null,
    compactRunning: false,
    editingModelId: null,
    updateInfo: null,
    approvals: new Map(),
    activeApprovalId: '',
    approvalBusy: false,
    refreshing: false,
  }

  const el = {
    dot: $('statusDot'),
    ownerChip: $('ownerChip'),
    contextBar: $('contextBar'),
    contextSegments: $('contextSegments'),
    contextValue: $('contextValue'),
    contextLegend: $('contextLegend'),
    contextPopover: $('contextPopover'),
    views: {
      chat: $('view-chat'),
      apps: $('view-apps'),
      tools: $('view-tools'),
      usage: $('view-usage'),
      schedule: $('view-schedule'),
      cron: $('view-cron'),
      ledger: $('view-ledger'),
      settings: $('view-settings'),
    },
    navButtons: Array.from(document.querySelectorAll('.nav-btn')),
    messages: $('messages'),
    runStatus: $('runStatus'),
    runStatusText: $('runStatusText'),
    runStatusElapsed: $('runStatusElapsed'),
    subagentStatus: $('subagentStatus'),
    subagentStatusText: $('subagentStatusText'),
    runInterrupt: $('runInterruptBtn'),
    chatUnread: $('chatUnread'),
    chatScrollbar: $('chatScrollbar'),
    chatScrollbarThumb: $('chatScrollbarThumb'),
    scrollBottomBtn: $('scrollBottomBtn'),
    refreshChatBtn: $('refreshChatBtn'),
    olderLoading: $('olderLoading'),
    olderLoadingText: $('olderLoadingText'),
    input: $('input'),
    composer: $('composer'),
    voiceModeBtn: $('voiceModeBtn'),
    talkBtn: $('talkBtn'),
    send: $('sendBtn'),
    attach: $('attachBtn'),
    attachSheet: $('attachSheet'),
    attachBackdrop: $('attachBackdrop'),
    attachCancel: $('attachCancel'),
    attachItems: Array.from(document.querySelectorAll('.sheet-item')),
    fileInput: $('fileInput'),
    attachPreview: $('attachPreview'),
    fileViewer: $('fileViewer'),
    fileViewerName: $('fileViewerName'),
    fileViewerBody: $('fileViewerBody'),
    fileViewerHint: $('fileViewerHint'),
    fileViewerSystem: $('fileViewerSystem'),
    fileViewerDownload: $('fileViewerDownload'),
    fileViewerMinimize: $('fileViewerMinimize'),
    fileViewerClose: $('fileViewerClose'),
    imageFeedbackSheet: $('imageFeedbackSheet'),
    imageFeedbackBackdrop: $('imageFeedbackBackdrop'),
    imageFeedbackTitle: $('imageFeedbackTitle'),
    imageFeedbackTags: $('imageFeedbackTags'),
    imageFeedbackNote: $('imageFeedbackNote'),
    imageFeedbackSave: $('imageFeedbackSave'),
    imageFeedbackSkip: $('imageFeedbackSkip'),
    minimizedShelf: $('minimizedShelf'),
    minimizedToggle: $('minimizedToggle'),
    minimizedCount: $('minimizedCount'),
    minimizedChevron: $('minimizedChevron'),
    minimizedList: $('minimizedList'),
    toolsBackBtn: $('toolsBackBtn'),
    toolCount: $('toolCount'),
    toolSearch: $('toolSearch'),
    toolScope: $('toolScope'),
    toolList: $('toolList'),
    usageGranularity: $('usageGranularity'),
    usageFrom: $('usageFrom'),
    usageTo: $('usageTo'),
    usagePeriodLabel: $('usagePeriodLabel'),
    usageCards: $('usageCards'),
    usageMeta: $('usageMeta'),
    usageChart: $('usageChart'),
    usageDetailsToggle: $('usageDetailsToggle'),
    usageMessageCount: $('usageMessageCount'),
    usageMessages: $('usageMessages'),
    usagePriceInput: $('usagePriceInput'),
    usagePriceOutput: $('usagePriceOutput'),
    usagePriceCacheRead: $('usagePriceCacheRead'),
    usagePriceCacheWrite: $('usagePriceCacheWrite'),
    usagePriceCurrency: $('usagePriceCurrency'),
    usagePriceSave: $('usagePriceSave'),
    usagePriceStatus: $('usagePriceStatus'),
    scheduleBackBtn: $('scheduleBackBtn'),
    cronBackBtn: $('cronBackBtn'),
    scheduleRefreshBtn: $('scheduleRefreshBtn'),
    cronRefreshBtn: $('cronRefreshBtn'),
    appGrid: $('appGrid'),
    scheduleSummary: $('scheduleSummary'),
    cronSummary: $('cronSummary'),
    schedulePane: $('schedulePane'),
    cronPane: $('cronPane'),
    addScheduleBtn: $('addScheduleBtn'),
    addCronBtn: $('addCronBtn'),
    scheduleList: $('scheduleList'),
    cronList: $('cronList'),
    ledgerSub: $('ledgerSub'),
    ledgerRefreshBtn: $('ledgerRefreshBtn'),
    ledgerPrevBtn: $('ledgerPrevBtn'),
    ledgerNextBtn: $('ledgerNextBtn'),
    ledgerMonthLabel: $('ledgerMonthLabel'),
    ledgerCards: $('ledgerCards'),
    ledgerBudget: $('ledgerBudget'),
    ledgerCats: $('ledgerCats'),
    ledgerEntries: $('ledgerEntries'),
    ledgerBackBtn: $('ledgerBackBtn'),
    scheduleModal: $('scheduleModal'),
    scheduleModalTitle: $('scheduleModalTitle'),
    scheduleModalClose: $('scheduleModalClose'),
    scheduleTitleInput: $('scheduleTitleInput'),
    scheduleStartInput: $('scheduleStartInput'),
    scheduleExpectedInput: $('scheduleExpectedInput'),
    scheduleRemindInput: $('scheduleRemindInput'),
    scheduleNotesInput: $('scheduleNotesInput'),
    schedulePriorityInput: $('schedulePriorityInput'),
    scheduleDeleteBtn: $('scheduleDeleteBtn'),
    scheduleSaveBtn: $('scheduleSaveBtn'),
    cronModal: $('cronModal'),
    cronModalTitle: $('cronModalTitle'),
    cronModalClose: $('cronModalClose'),
    cronIdInput: $('cronIdInput'),
    cronSummaryInput: $('cronSummaryInput'),
    cronRuleType: $('cronRuleType'),
    cronRuleWeekly: $('cronRuleWeekly'),
    cronRuleMonthly: $('cronRuleMonthly'),
    cronRuleHM: $('cronRuleHM'),
    cronRuleMinuteOnly: $('cronRuleMinuteOnly'),
    cronRuleOnce: $('cronRuleOnce'),
    cronRuleIdle: $('cronRuleIdle'),
    cronDowInput: $('cronDowInput'),
    cronDomInput: $('cronDomInput'),
    cronHourInput: $('cronHourInput'),
    cronMinuteInput: $('cronMinuteInput'),
    cronMinuteOnlyInput: $('cronMinuteOnlyInput'),
    cronOnceInput: $('cronOnceInput'),
    cronIdleHoursInput: $('cronIdleHoursInput'),
    cronRefireInput: $('cronRefireInput'),
    cronPromptInput: $('cronPromptInput'),
    cronEnabledInput: $('cronEnabledInput'),
    cronDeleteBtn: $('cronDeleteBtn'),
    cronSaveBtn: $('cronSaveBtn'),
    cronArchiveModal: $('cronArchiveModal'),
    cronArchiveTitle: $('cronArchiveTitle'),
    cronArchiveClose: $('cronArchiveClose'),
    cronArchiveList: $('cronArchiveList'),
    personaEntry: $('personaEntry'),
    personaSummary: $('personaSummary'),
    personaPreview: $('personaPreview'),
    editPersona: $('editPersona'),
    personaModal: $('personaModal'),
    personaCancel: $('personaCancel'),
    personaPresets: $('personaPresets'),
    personaPresetsWrap: $('personaPresetsWrap'),
    personaPresetsSettings: $('personaPresetsSettings'),
    personaPresetsSettingsWrap: $('personaPresetsSettingsWrap'),
    personaContent: $('personaContent'),
    personaStatusStyle: $('personaStatusStyle'),
    personaSuffixRow: $('personaSuffixRow'),
    personaStatusSuffix: $('personaStatusSuffix'),
    personaMoreSettings: $('personaMoreSettings'),
    personaReset: $('personaReset'),
    personaSave: $('personaSave'),
    openToolsBtn: $('openToolsBtn'),
    settingsStatus: $('settingsStatus'),
    settingsUrl: $('settingsUrl'),
    settingsNickname: $('settingsNickname'),
    settingsAccount: $('settingsAccount'),
    settingsAccountId: $('settingsAccountId'),
    settingsOwnerStatus: $('settingsOwnerStatus'),
    editNickname: $('editNickname'),
    nicknameInput: $('nicknameInput'),
    assistantName: $('assistantName'),
    moodBadge: $('moodBadge'),
    settingsAssistantName: $('settingsAssistantName'),
    assistantNameInput: $('assistantNameInput'),
    editAssistantName: $('editAssistantName'),
    editConnection: $('editConnection'),
    reconnectBtn: $('reconnectBtn'),
    addModel: $('addModel'),
    modelList: $('modelList'),
    deviceList: $('deviceList'),
    notifySection: $('notifySection'),
    notifyStatus: $('notifyStatus'),
    notifyToggle: $('notifyToggle'),
    notifyTestBtn: $('notifyTestBtn'),
    batteryStatus: $('batteryStatus'),
    exactAlarmStatus: $('exactAlarmStatus'),
    listenerStatus: $('listenerStatus'),
    openBatteryBtn: $('openBatteryBtn'),
    openStartupBtn: $('openStartupBtn'),
    openNotifySettingsBtn: $('openNotifySettingsBtn'),
    openExactAlarmBtn: $('openExactAlarmBtn'),
    openListenerSettingsBtn: $('openListenerSettingsBtn'),
    openAppSettingsBtn: $('openAppSettingsBtn'),
    voiceReplyToggle: $('voiceReplyToggle'),
    testModeToggle: $('testModeToggle'),
    updateSection: $('updateSection'),
    updateStatus: $('updateStatus'),
    appVersion: $('appVersion'),
    checkUpdateBtn: $('checkUpdateBtn'),
    installUpdateBtn: $('installUpdateBtn'),
    setup: $('setup'),
    setupUrl: $('setupUrl'),
    setupOwnerToken: $('setupOwnerToken'),
    setupSave: $('setupSave'),
    setupBack: $('setupBack'),
    setupError: $('setupError'),
    login: $('login'),
    loginNickname: $('loginNickname'),
    loginUsername: $('loginUsername'),
    loginPassword: $('loginPassword'),
    loginError: $('loginError'),
    loginBtn: $('loginBtn'),
    registerBtn: $('registerBtn'),
    advancedSetup: $('advancedSetup'),
    logoutBtn: $('logoutBtn'),
    modelModal: $('modelModal'),
    modelModalTitle: $('modelModalTitle'),
    modelCancel: $('modelCancel'),
    modelCapability: $('modelCapability'),
    modelChatBox: $('modelChatBox'),
    modelConfigText: $('modelConfigText'),
    modelContextWindow: $('modelContextWindow'),
    modelFields: $('modelFields'),
    modelName: $('modelName'),
    modelProvider: $('modelProvider'),
    modelBaseUrl: $('modelBaseUrl'),
    modelId: $('modelId'),
    modelApiKey: $('modelApiKey'),
    modelEnabled: $('modelEnabled'),
    modelHint: $('modelHint'),
    modelTestResult: $('modelTestResult'),
    modelTest: $('modelTest'),
    modelSave: $('modelSave'),
    toolModal: $('toolModal'),
    toolModalTitle: $('toolModalTitle'),
    toolCancel: $('toolCancel'),
    toolModalBody: $('toolModalBody'),
    toolSave: $('toolSave'),
    approvalModal: $('approvalModal'),
    approvalSummary: $('approvalSummary'),
    approvalCommand: $('approvalCommand'),
    approvalHint: $('approvalHint'),
    approvalAllow: $('approvalAllow'),
    approvalDeny: $('approvalDeny'),
  }

  // ── utilities ───────────────────────────────────────────────────────────

  function pad2(n) {
    return String(n).padStart(2, '0')
  }
  function localDateKey(date = new Date()) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
  }
  function todayKey() {
    return localDateKey(new Date())
  }
  function parseLocalDateKey(key) {
    const [year, month, day] = String(key || '').split('-').map(Number)
    return new Date(year || new Date().getFullYear(), (month || 1) - 1, day || 1)
  }
  function addDays(date, days) {
    const next = new Date(date)
    next.setDate(next.getDate() + days)
    return next
  }
  function startOfWeek(date) {
    const next = new Date(date)
    const offset = (next.getDay() + 6) % 7
    next.setDate(next.getDate() - offset)
    next.setHours(0, 0, 0, 0)
    return next
  }
  // 区间选择：state.usageFrom / usageTo 是「含首含尾」的日期键，
  // 请求时把结束日 +1 天变成半开区间。
  function usageRangeFromKeys(fromKey, toKey) {
    const from = parseLocalDateKey(fromKey)
    const endDay = parseLocalDateKey(toKey || fromKey)
    const to = endDay.getTime() >= from.getTime() ? addDays(endDay, 1) : addDays(from, 1)
    return { from, to }
  }
  function currentUsageRange() {
    return usageRangeFromKeys(state.usageFrom, state.usageTo)
  }
  // 预设都按自然周期、从 0 点起算：今天=今天 0 点，本周=周一 0 点，本月=1 日 0 点，全量=全部记录
  function usagePresetKeys(granularity) {
    const today = new Date()
    const todayK = localDateKey(today)
    if (granularity === 'all') return { fromKey: '2000-01-01', toKey: todayK }
    if (granularity === 'week') {
      return { fromKey: localDateKey(startOfWeek(today)), toKey: todayK }
    }
    if (granularity === 'month') {
      const start = new Date(today.getFullYear(), today.getMonth(), 1)
      return { fromKey: localDateKey(start), toKey: todayK }
    }
    return { fromKey: todayK, toKey: todayK }
  }
  function usagePeriodLabel(granularity, from, to) {
    const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
    const last = addDays(to, -1)
    if (granularity === 'all') return '全部数据'
    if (granularity === 'today') {
      return `${from.getFullYear()}年${from.getMonth() + 1}月${from.getDate()}日 ${weekdays[from.getDay()]}`
    }
    if (granularity === 'week') {
      return `本周 ${from.getMonth() + 1}月${from.getDate()}日 - ${last.getMonth() + 1}月${last.getDate()}日`
    }
    if (granularity === 'month') {
      return `本月 ${from.getFullYear()}年${from.getMonth() + 1}月1日 - ${last.getMonth() + 1}月${last.getDate()}日`
    }
    return `${from.getFullYear()}.${from.getMonth() + 1}.${from.getDate()} - ${last.getFullYear()}.${last.getMonth() + 1}.${last.getDate()}`
  }

  function read(key, fallback) {
    try { return localStorage.getItem(key) ?? fallback } catch { return fallback }
  }
  function write(key, value) {
    try { localStorage.setItem(key, value) } catch {}
  }
  function remove(key) {
    try { localStorage.removeItem(key) } catch {}
  }

  // ── 会话本地缓存（被杀后台后先出画面，再后台增量同步） ────────────────
  const SESSION_CACHE_MAX = 120
  let sessionCacheTimer = null

  function saveSessionCache() {
    if (!state.url || !state.sessionId || !state.messages.length) return
    try {
      write(KEYS.sessionCache, JSON.stringify({
        v: 1,
        url: state.url,
        sessionId: state.sessionId,
        cursor: state.syncCursor || 0,
        oldestSeq: state.oldestSeq || 0,
        hasMore: !!state.hasMore,
        messages: dedupeMessageList(state.messages).slice(-SESSION_CACHE_MAX),
        savedAt: new Date().toISOString(),
      }))
    } catch {}
  }

  function scheduleSessionCacheSave(delay = 1500) {
    clearTimeout(sessionCacheTimer)
    sessionCacheTimer = setTimeout(() => { sessionCacheTimer = null; saveSessionCache() }, delay)
  }

  function loadSessionCache() {
    try {
      const raw = read(KEYS.sessionCache, '')
      if (!raw) return null
      const data = JSON.parse(raw)
      if (!data || data.v !== 1 || !Array.isArray(data.messages) || !data.messages.length) return null
      if (data.url !== state.url) return null
      return data
    } catch { return null }
  }

  /** 首屏先渲染本地缓存，网络同步失败也不会白屏。 */
  // 清掉旧版本缓存里可能残留的重复消息（同一条回复曾经存了两次）
  function dedupeMessageList(list) {
    const out = []
    for (const item of Array.isArray(list) ? list : []) {
      if (!out.some(existing => messagesLookSame(existing, item))) out.push(item)
    }
    return out
  }

  function restoreSessionCache() {
    const cached = loadSessionCache()
    if (!cached) return null
    state.sessionId = cached.sessionId || ''
    state.syncCursor = Number(cached.cursor || 0)
    state.oldestSeq = Number(cached.oldestSeq || 0)
    state.hasMore = !!cached.hasMore
    state.messages = dedupeMessageList(cached.messages)
    renderMessages(state.messages)
    nativePageReady()
    return cached
  }

  function mask(value) {
    if (!value) return '未配置'
    if (value.length <= 8) return '已配置'
    return `${value.slice(0, 4)}****${value.slice(-4)}`
  }
  function absUrl(url) {
    if (!url) return ''
    if (/^(blob:|data:)/i.test(url)) return url
    const absolute = /^https?:/i.test(url)
      ? url
      : (url.startsWith('/') ? state.url + url : `${state.url}/${url}`)
    // 文件/媒体 URL 统一附加登录用户 token；旧访问令牌不再用于身份。
    try {
      const parsed = new URL(absolute)
      const sameOrigin = parsed.origin === new URL(state.url).origin
      const isAsset = parsed.pathname.startsWith('/api/file/') || parsed.pathname.startsWith('/api/v1/media/')
      if (state.token && sameOrigin && (isAsset || parsed.searchParams.has('token'))) {
        parsed.searchParams.set('token', state.token)
      }
      return parsed.toString()
    } catch {
      return absolute
    }
  }
  /**
   * APK/文件在 WebView 里直接点击只会被当成页面加载。把裸 IP 换成 nip.io
   * 别名，让 Android 把它交给系统浏览器/下载器，而不是留在 WebView 里。
   */
  function browserSafeUrl(url) {
    const absolute = absUrl(url)
    try {
      const parsed = new URL(absolute)
      if (/^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname)) {
        parsed.hostname = `${parsed.hostname}.nip.io`
      }
      return parsed.toString()
    } catch {
      return absolute
    }
  }
  function formatTime(ts) {
    if (!ts) return ''
    try {
      return new Date(ts).toLocaleString('zh-CN', {
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      })
    } catch { return '' }
  }
  function formatTokens(n) {
    const value = Number(n) || 0
    if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`
    if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`
    if (value >= 1e3) return `${(value / 1e3).toFixed(1)}k`
    return String(Math.round(value))
  }
  function formatTokenExact(n) {
    return Math.round(Number(n) || 0).toLocaleString('zh-CN')
  }
  function formatCost(value, currency = 'USD') {
    const n = Number(value)
    if (!Number.isFinite(n)) return '—'
    const symbol = currency === 'CNY' ? '¥' : '$'
    if (n === 0) return `${symbol}0`
    if (n < 0.0001) return `${symbol}<0.0001`
    if (n < 0.01) return `${symbol}${n.toFixed(4)}`
    return `${symbol}${n.toFixed(3)}`
  }
  function formatDuration(ms) {
    const value = Number(ms) || 0
    if (value >= 60000) return `${(value / 60000).toFixed(1)} 分钟`
    if (value >= 1000) return `${(value / 1000).toFixed(1)} 秒`
    return `${Math.round(value)} ms`
  }
  function setStatus(text, mode) {
    state.connectionStatus = text
    if (el.status) el.status.textContent = text
    if (el.dot) {
      el.dot.className = 'dot' + (mode ? ' ' + mode : '')
      el.dot.title = text
    }
    if (el.settingsStatus) el.settingsStatus.textContent = text
  }
  function setOwnerChip(owner) {
    el.ownerChip.classList.toggle('hidden', !owner)
  }
  function toast(text) {
    appendMessage({ role: 'system', text, ts: new Date().toISOString() })
  }

  // 短暂出现后自动消失的浮动提示（不会留在聊天记录里）
  let flashNode = null
  let flashTimer = null
  function flash(text) {
    if (!flashNode) {
      flashNode = document.createElement('div')
      flashNode.className = 'flash-toast'
      document.body.appendChild(flashNode)
    }
    flashNode.textContent = text || ''
    flashNode.classList.add('show')
    clearTimeout(flashTimer)
    flashTimer = setTimeout(() => {
      if (flashNode) flashNode.classList.remove('show')
    }, 1600)
  }

  const CONTEXT_GROUPS = [
    { id: 'system', label: '系统', color: '#3987e5', ids: ['system_prompt'] },
    { id: 'messages', label: '历史', color: '#d95926', ids: ['messages'] },
    { id: 'tools', label: '工具', color: '#199e70', ids: ['system_tools', 'mcp_tools', 'mcp_instructions', 'custom_agents'] },
    { id: 'memory', label: '长期记忆', color: '#9085e9', ids: ['memory_files', 'skills'] },
    { id: 'buffer', label: '预留', color: '#c98500', ids: ['autocompact_buffer', 'compact_buffer'] },
    { id: 'other', label: '其他', color: '#d55181', ids: [] },
  ]

  function contextCategoryId(category) {
    if (category.id) return category.id
    const name = String(category.name || '').toLowerCase()
    if (name.includes('system prompt')) return 'system_prompt'
    if (name.includes('system tool')) return 'system_tools'
    if (name.includes('mcp')) return name.includes('instruction') ? 'mcp_instructions' : 'mcp_tools'
    if (name.includes('message')) return 'messages'
    if (name.includes('memory')) return 'memory_files'
    if (name.includes('skill')) return 'skills'
    if (name.includes('agent')) return 'custom_agents'
    if (name.includes('autocompact')) return 'autocompact_buffer'
    if (name.includes('compact')) return 'compact_buffer'
    if (name.includes('free')) return 'free_space'
    return ''
  }

  function renderContext(context) {
    state.context = context || null
    if (!el.contextSegments || !el.contextValue) return
    el.contextSegments.textContent = ''
    el.contextLegend.textContent = ''
    el.contextPopover.textContent = ''
    if (!context || !Array.isArray(context.categories) || !context.categories.length) {
      el.contextValue.textContent = '—'
      el.contextBar.classList.add('empty')
      const hint = document.createElement('div')
      hint.className = 'context-popover-row'
      hint.textContent = '等待下一次回复后显示上下文明细'
      el.contextPopover.appendChild(hint)
      appendContextActions()
      return
    }

    const max = Number(context.maxTokens) || Number(context.rawMaxTokens) || 0
    const total = Number(context.totalTokens) || 0
    const groups = CONTEXT_GROUPS.map(group => ({ ...group, tokens: 0 }))
    for (const category of context.categories) {
      const categoryId = category ? contextCategoryId(category) : ''
      if (!category || category.kind === 'deferred' || categoryId === 'free_space') continue
      const group = groups.find(item => item.ids.includes(categoryId))
        || groups.find(item => item.id === 'other')
      group.tokens += Number(category.tokens) || 0
    }
    const summed = groups.reduce((sum, group) => sum + group.tokens, 0)
    if (total > summed) groups.find(group => group.id === 'other').tokens += total - summed
    const visible = groups.filter(group => group.tokens > 0)
    const denominator = max || Math.max(total, 1)

    for (const group of visible) {
      const percent = group.tokens / denominator * 100
      const segment = document.createElement('span')
      segment.className = 'context-segment'
      segment.style.background = group.color
      segment.style.width = `${Math.max(0.4, percent)}%`
      segment.title = `${group.label} · ${formatTokens(group.tokens)} tokens`
      segment.setAttribute('aria-label', segment.title)
      el.contextSegments.appendChild(segment)
    }
    el.contextBar.classList.toggle('empty', !visible.length)
    const percentage = Number(context.percentage) || (max ? total / max * 100 : 0)
    const compacted = !!context.pendingCompact
    el.contextValue.textContent = max
      ? `${formatTokens(max)} · ${Math.round(percentage)}%${compacted ? ' · 压缩后' : ''}`
      : '—'
    el.contextValue.title = compacted
      ? '已压缩：这里按压缩后的预估占用显示，下一轮回复后更新为精确统计'
      : ''

    // 图例固定五类：系统 / 历史 / 工具 / 长期记忆 / 预留（0 也显示，和记忆系统对应）
    for (const group of groups.filter(item => item.id !== 'other')) {
      const item = document.createElement('span')
      item.className = 'context-legend-item' + (group.tokens > 0 ? '' : ' empty')
      const dot = document.createElement('span')
      dot.className = 'context-legend-dot'
      dot.style.background = group.color
      if (group.tokens <= 0) dot.style.opacity = '0.45'
      const label = document.createElement('span')
      label.textContent = group.label
      item.appendChild(dot)
      item.appendChild(label)
      el.contextLegend.appendChild(item)
    }

    const usedForBar = Math.max(total, summed)
    const free = Math.max(0, max - usedForBar)
    const rows = groups.filter(item => item.id !== 'other')
    if (free > 0) rows.push({ id: 'free', label: '空闲', color: 'rgba(242,239,228,0.28)', tokens: free })
    for (const row of rows) {
      const rowEl = document.createElement('div')
      rowEl.className = 'context-popover-row'
      const dot = document.createElement('span')
      dot.className = 'context-legend-dot'
      dot.style.background = row.color
      const name = document.createElement('span')
      name.className = 'context-popover-name'
      name.textContent = row.label
      const value = document.createElement('span')
      value.className = 'context-popover-value'
      value.textContent = formatTokens(row.tokens)
      rowEl.appendChild(dot)
      rowEl.appendChild(name)
      rowEl.appendChild(value)
      el.contextPopover.appendChild(rowEl)
    }
    if (compacted) {
      const note = document.createElement('div')
      note.className = 'context-popover-hint context-popover-compacted'
      note.textContent = '已压缩：以上为压缩后的预估占用，下一轮回复后更新为精确统计'
      el.contextPopover.appendChild(note)
    }
    appendContextActions()
  }

  /** 上下文弹层底部：主动压缩按钮（下一回合生效，不删除聊天记录）。 */
  function appendContextActions() {
    if (!el.contextPopover) return
    const divider = document.createElement('div')
    divider.className = 'context-popover-divider'
    el.contextPopover.appendChild(divider)
    const hint = document.createElement('div')
    hint.className = 'context-popover-hint'
    hint.textContent = '压缩后下一轮对话生效，不会删除聊天记录'
    el.contextPopover.appendChild(hint)
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'context-compact-btn'
    button.disabled = !!state.compactRunning
    button.textContent = state.compactRunning ? '正在压缩上下文…' : '压缩上下文'
    button.addEventListener('click', event => {
      event.stopPropagation()
      requestContextCompact(button)
    })
    el.contextPopover.appendChild(button)
  }

  async function requestContextCompact(button) {
    if (state.compactRunning) return
    if (state.runStatus.raw) {
      toast('等这一轮回复完再压缩喵～')
      return
    }
    state.compactRunning = true
    button.disabled = true
    button.textContent = '正在压缩上下文…'
    let data = null
    let failure = ''
    let compactedSeqBefore = null
    try {
      const current = await api('/api/v1/session/current')
      compactedSeqBefore = Number(current.session?.compactedSeq || 0)
    } catch {}
    try {
      data = await api('/api/v1/session/compact', { method: 'POST', body: {} })
    } catch (err) {
      if (compactedSeqBefore !== null) {
        try {
          const current = await api('/api/v1/session/current')
          const compactedSeqAfter = Number(current.session?.compactedSeq || 0)
          if (compactedSeqAfter > compactedSeqBefore) {
            state.context = current.context || state.context
            renderContext(state.context)
            data = { ok: true, partial: false, reconciled: true }
          }
        } catch {}
      }
      if (!data) failure = err.message
    } finally {
      state.compactRunning = false
    }
    if (failure) {
      toast(`压缩失败：${failure}`)
      renderContext(state.context)
      return
    }
    if (data.partial) {
      toast('旧消息比较多，已经压了一部分，再点一次继续喵')
    } else {
      toast('压缩完成喵～上下文条已按压缩后整理')
    }
    // 弹层保持打开：刷新后直接能看到压缩后的明细和更短的彩条。
    await refreshContext()
  }

  if (el.contextBar) {
    el.contextBar.addEventListener('click', event => {
      event.stopPropagation()
      el.contextPopover.classList.toggle('hidden')
    })
  }
  document.addEventListener('click', event => {
    if (!el.contextPopover || el.contextPopover.classList.contains('hidden')) return
    if (el.contextPopover.contains(event.target) || el.contextBar.contains(event.target)) return
    el.contextPopover.classList.add('hidden')
  })
  renderContext(null)

  // ── 文件查看器（App 内打开 + 最小化到右侧） ─────────────────────────────
  const VIEWER_VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'])
  const VIEWER_AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'amr'])
  const VIEWER_TEXT_EXTS = new Set([
    'txt', 'json', 'csv', 'tsv', 'log', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
    'css', 'scss', 'less', 'html', 'htm', 'xml', 'yml', 'yaml', 'toml', 'ini', 'conf', 'env',
    'py', 'sh', 'bash', 'bat', 'ps1', 'sql', 'java', 'kt', 'go', 'rs', 'c', 'h', 'cpp', 'hpp',
  ])
  const VIEWER_DOC_EXTS = new Set(['pdf', 'doc', 'docx', 'xls', 'xlsx'])
  const MINIMIZED_LIMIT = 12

  let viewerFile = null
  let viewerRenderToken = 0
  let minimizedShelfCollapsed = false
  let pendingImageFeedback = null
  const IMAGE_FEEDBACK_TAGS = ['风格', '构图', '配色', '人物', '细节', '文字', '氛围']

  function fileExt(name) {
    const parts = String(name || '').split('.')
    return parts.length > 1 ? parts.pop().toLowerCase() : ''
  }

  function viewerTypeOf(item) {
    const ext = fileExt(item.name)
    if (item.kind === 'image' || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(ext)) return 'image'
    if (item.kind === 'video' || VIEWER_VIDEO_EXTS.has(ext)) return 'video'
    if (item.kind === 'audio' || VIEWER_AUDIO_EXTS.has(ext)) return 'audio'
    if (ext === 'md' || ext === 'markdown') return 'markdown'
    if (VIEWER_TEXT_EXTS.has(ext)) return 'text'
    if (VIEWER_DOC_EXTS.has(ext)) return 'doc'
    return 'other'
  }

  function viewerFileUrl(item) {
    if (!item) return ''
    if (item.id) return absUrl(`/api/file/${encodeURIComponent(item.id)}`)
    return absUrl(item.url || '')
  }

  function setViewerHint(text) {
    if (!el.fileViewerHint) return
    el.fileViewerHint.textContent = text || ''
    el.fileViewerHint.classList.toggle('hidden', !text)
  }

  function openFileViewer(raw) {
    if (!el.fileViewer || !el.fileViewerBody) return
    const item = {
      id: raw?.id || '',
      name: raw?.name || '文件',
      url: raw?.url || '',
      kind: raw?.kind || 'file',
      size: raw?.size || 0,
    }
    item.key = item.id ? `id:${item.id}` : `url:${item.url}`
    viewerFile = item
    el.fileViewerName.textContent = item.name
    el.fileViewer.classList.remove('hidden')
    document.body.classList.add('viewer-open')
    renderFileViewer()
  }

  // 兼容旧调用：聊天里的图片/文内图片统一走文件查看器
  function openImageViewer(url, name) {
    openFileViewer({ name: name || '图片', url, kind: 'image' })
  }

  async function renderFileViewer() {
    const item = viewerFile
    if (!item || !el.fileViewerBody) return
    const token = ++viewerRenderToken
    const body = el.fileViewerBody
    body.textContent = ''
    setViewerHint('')
    const type = viewerTypeOf(item)
    if (el.fileViewerSystem) {
      el.fileViewerSystem.classList.toggle('hidden', type === 'image' || type === 'video' || type === 'audio')
    }
    const src = viewerFileUrl(item)
    if (!src) {
      renderViewerEmpty('文件地址为空，可能已被清理')
      return
    }
    if (type === 'image') {
      const img = document.createElement('img')
      img.alt = item.name
      img.src = src
      img.addEventListener('error', () => {
        if (token !== viewerRenderToken) return
        body.textContent = ''
        renderViewerEmpty('图片加载失败，可能已过期')
      })
      body.appendChild(img)
      return
    }
    if (type === 'video') {
      const video = document.createElement('video')
      video.src = src
      video.controls = true
      video.playsInline = true
      body.appendChild(video)
      return
    }
    if (type === 'audio') {
      const audio = document.createElement('audio')
      audio.src = src
      audio.controls = true
      body.appendChild(audio)
      return
    }
    if (type === 'text' || type === 'markdown') {
      setViewerHint('正在读取…')
      try {
        const res = await fetch(src, { credentials: 'omit' })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const raw = await res.text()
        if (token !== viewerRenderToken) return
        const text = raw.length > 300000 ? `${raw.slice(0, 300000)}\n\n……（文件较大，仅显示前 300000 字）` : raw
        setViewerHint(raw.length > 300000 ? '文件较大，仅显示前面部分' : '')
        if (type === 'markdown') {
          const md = document.createElement('div')
          md.className = 'md file-viewer-md'
          renderMarkdown(md, text)
          body.appendChild(md)
        } else {
          const pre = document.createElement('pre')
          pre.textContent = text
          body.appendChild(pre)
        }
      } catch (err) {
        if (token !== viewerRenderToken) return
        setViewerHint('')
        renderViewerEmpty(`读取失败：${err.message}`)
      }
      return
    }
    if (type === 'doc') {
      if (!item.id) {
        renderViewerEmpty('这类文档需要从聊天里的文件打开，才能生成预览')
        return
      }
      setViewerHint('正在解析文档文字…')
      try {
        const data = await api(`/api/v1/file/${encodeURIComponent(item.id)}/preview`)
        if (token !== viewerRenderToken) return
        const text = String(data.text || '')
        if (!text.trim()) {
          const note = data.meta?.note || '没有提取到文字，可能是扫描件或图片型文件'
          setViewerHint('')
          renderViewerEmpty(note)
          return
        }
        setViewerHint('文字提取预览：复杂版式、图片和表格样式可能丢失；要看原样点右上角「系统打开」')
        const pre = document.createElement('pre')
        pre.textContent = data.meta?.truncated ? `${text}\n\n……（预览已截断，完整内容请系统打开）` : text
        body.appendChild(pre)
      } catch (err) {
        if (token !== viewerRenderToken) return
        setViewerHint('')
        renderViewerEmpty(`解析失败：${err.message}`)
      }
      return
    }
    renderViewerEmpty('这个类型暂不支持 App 内预览，可以交给系统应用打开')
  }

  function renderViewerEmpty(text) {
    const box = document.createElement('div')
    box.className = 'file-viewer-empty'
    const icon = document.createElement('div')
    icon.className = 'file-viewer-empty-icon'
    icon.textContent = '📄'
    const tip = document.createElement('div')
    tip.textContent = text || '暂时无法预览'
    const actions = document.createElement('div')
    actions.className = 'file-viewer-empty-actions'
    const openBtn = document.createElement('button')
    openBtn.type = 'button'
    openBtn.textContent = '系统打开'
    openBtn.addEventListener('click', openViewerSystem)
    const downloadBtn = document.createElement('button')
    downloadBtn.type = 'button'
    downloadBtn.textContent = '下载'
    downloadBtn.addEventListener('click', downloadViewerFile)
    actions.appendChild(openBtn)
    actions.appendChild(downloadBtn)
    box.appendChild(icon)
    box.appendChild(tip)
    box.appendChild(actions)
    el.fileViewerBody.appendChild(box)
  }

  function openViewerSystem() {
    if (!viewerFile) return
    const url = browserSafeUrl(viewerFileUrl(viewerFile))
    const bridge = notifyBridge()
    try {
      if (bridge && typeof bridge.openExternal === 'function') {
        bridge.openExternal(url)
        return
      }
      window.open(url, '_blank', 'noopener')
    } catch {}
  }

  function downloadViewerFile() {
    if (!viewerFile) return
    const url = browserSafeUrl(viewerFileUrl(viewerFile))
    const name = viewerFile.name || 'file'
    const bridge = notifyBridge()
    try {
      if (bridge && typeof bridge.downloadFile === 'function') {
        const ok = bridge.downloadFile(url, name)
        flash(ok
          ? `已开始下载，文件在手机「下载」文件夹：${name}`
          : '下载没有启动，检查网络或存储权限喵')
        return
      }
      const link = document.createElement('a')
      link.href = url
      link.download = name
      link.target = '_blank'
      link.rel = 'noopener'
      link.click()
    } catch {}
  }

  function closeFileViewer() {
    if (!el.fileViewer) return
    el.fileViewer.classList.add('hidden')
    if (el.fileViewerBody) el.fileViewerBody.textContent = ''
    setViewerHint('')
    viewerRenderToken += 1
    viewerFile = null
    document.body.classList.remove('viewer-open')
  }

  function minimizeViewerFile() {
    if (!viewerFile) return
    addMinimizedFile(viewerFile)
    closeFileViewer()
    flash('已最小化到文件架')
  }

  function quitViewerFile() {
    const key = viewerFile?.key || ''
    closeFileViewer()
    if (key) removeMinimizedFile(key, { silent: true })
  }

  // ── 右侧最小化列表 ─────────────────────────────────────────────────────
  function readMinimizedFiles() {
    try {
      const value = JSON.parse(read(KEYS.minimizedFiles, '[]'))
      return Array.isArray(value)
        ? value.filter(item => item && item.key && item.name).slice(-MINIMIZED_LIMIT)
        : []
    } catch {
      return []
    }
  }

  function writeMinimizedFiles(items) {
    write(KEYS.minimizedFiles, JSON.stringify((items || []).slice(-MINIMIZED_LIMIT)))
  }

  function addMinimizedFile(item) {
    if (!item) return
    const list = readMinimizedFiles().filter(existing => existing.key !== item.key)
    list.push({
      key: item.key,
      id: item.id || '',
      name: item.name,
      url: item.url || '',
      kind: item.kind || 'file',
      size: item.size || 0,
      addedAt: Date.now(),
    })
    writeMinimizedFiles(list)
    minimizedShelfCollapsed = false
    renderMinimizedShelf()
  }

  function removeMinimizedFile(key, opts = {}) {
    if (!key) return
    const before = readMinimizedFiles()
    const after = before.filter(item => item.key !== key)
    if (after.length === before.length) return
    writeMinimizedFiles(after)
    renderMinimizedShelf()
    if (!opts.silent) flash('已从文件架移除')
  }

  function renderMinimizedShelf() {
    if (!el.minimizedShelf || !el.minimizedList) return
    const items = readMinimizedFiles()
    // 文件架常驻：即使没有最小化文件，也保留入口和数量
    const visible = !!state.token
    el.minimizedShelf.classList.toggle('hidden', !visible)
    if (!visible) return
    el.minimizedShelf.classList.toggle('is-empty', items.length === 0)
    if (el.minimizedCount) {
      el.minimizedCount.textContent = items.length > 99 ? '99+' : String(items.length)
    }
    el.minimizedShelf.classList.toggle('collapsed', minimizedShelfCollapsed || items.length === 0)
    if (el.minimizedChevron) el.minimizedChevron.textContent = (minimizedShelfCollapsed || items.length === 0) ? '▸' : '▾'
    el.minimizedList.textContent = ''
    if (!items.length) return
    for (const item of items) {
      const visual = fileVisual(item.name)
      const card = document.createElement('div')
      card.className = 'minimized-rail-item'
      card.title = item.name
      card.setAttribute('role', 'button')
      card.tabIndex = 0
      const top = document.createElement('div')
      top.className = 'rail-item-top'
      const type = document.createElement('span')
      type.className = `shelf-type ${visual.cls}`
      type.textContent = visual.label.slice(0, 4)
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'rail-remove'
      remove.setAttribute('aria-label', `关闭 ${item.name}`)
      remove.textContent = '×'
      remove.addEventListener('click', event => {
        event.stopPropagation()
        removeMinimizedFile(item.key)
      })
      top.appendChild(type)
      top.appendChild(remove)
      const name = document.createElement('div')
      name.className = 'rail-name'
      name.textContent = item.name
      const open = () => {
        openFileViewer({ id: item.id, name: item.name, url: item.url, kind: item.kind, size: item.size })
      }
      card.addEventListener('click', open)
      card.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          open()
        }
      })
      card.appendChild(top)
      card.appendChild(name)
      el.minimizedList.appendChild(card)
    }
  }

  function setUnread(count) {
    state.unread = Math.max(0, Number(count) || 0)
    if (!el.chatUnread) return
    if (state.unread > 0) {
      el.chatUnread.textContent = state.unread > 99 ? '99+' : String(state.unread)
      el.chatUnread.classList.remove('hidden')
    } else {
      el.chatUnread.textContent = ''
      el.chatUnread.classList.add('hidden')
    }
  }

  let readTimer = null
  function markReadSoon() {
    if (!state.token || state.tab !== 'chat' || document.visibilityState !== 'visible') return
    clearTimeout(readTimer)
    readTimer = setTimeout(async () => {
      try {
        const data = await api('/api/v1/read', { method: 'POST', body: {} })
        setUnread(data.unread || 0)
      } catch {}
    }, 220)
  }

  function readOutbox() {
    try {
      const value = JSON.parse(read(KEYS.outbox, '[]'))
      return Array.isArray(value) ? value : []
    } catch {
      return []
    }
  }

  function writeOutbox(items) {
    write(KEYS.outbox, JSON.stringify((items || []).slice(-50)))
  }

  function newClientMessageId() {
    try {
      if (window.crypto?.randomUUID) return window.crypto.randomUUID()
    } catch {}
    return `cim_${Date.now()}_${Math.random().toString(16).slice(2)}`
  }

  function readLocalFiles() {
    try {
      const value = JSON.parse(read(KEYS.localFiles, '[]'))
      return Array.isArray(value) ? value : []
    } catch {
      return []
    }
  }

  function rememberLocalFile(file) {
    if (!file || !state.sessionId) return
    const item = { ...file, sessionId: state.sessionId }
    const items = readLocalFiles().filter(existing =>
      !(existing.url === item.url && existing.ts === item.ts))
    items.push(item)
    write(KEYS.localFiles, JSON.stringify(items.slice(-30)))
  }

  function queueOutgoing(item) {
    const items = readOutbox()
    items.push({ ...item, clientMessageId: item.clientMessageId || newClientMessageId() })
    writeOutbox(items)
  }

  let olderLoadingTimer = null
  function showOlderLoading(text = '正在加载更早消息…') {
    if (!el.olderLoading) return
    clearTimeout(olderLoadingTimer)
    if (el.olderLoadingText) el.olderLoadingText.textContent = text
    el.olderLoading.classList.remove('hidden')
  }
  function hideOlderLoading(delay = 0) {
    if (!el.olderLoading) return
    clearTimeout(olderLoadingTimer)
    olderLoadingTimer = setTimeout(() => el.olderLoading.classList.add('hidden'), delay)
  }

  let sessionRefreshTimer = null
  function refreshCurrentSessionSoon() {
    if (!state.token) return
    clearTimeout(sessionRefreshTimer)
    // 有游标就只拉增量；游标缺失/会话切换时 syncCurrentSession 会自行回退到全量
    sessionRefreshTimer = setTimeout(() => { syncCurrentSession().catch(() => {}) }, 180)
  }

  function sortChatMessages(list) {
    list.sort((a, b) => {
      const at = Date.parse(a.ts || '') || 0
      const bt = Date.parse(b.ts || '') || 0
      if (at !== bt) return at - bt
      const as = Number.isInteger(a.seq) ? a.seq : Number.MAX_SAFE_INTEGER
      const bs = Number.isInteger(b.seq) ? b.seq : Number.MAX_SAFE_INTEGER
      return as - bs
    })
    return list
  }

  /** 增量同步：只拉上次 cursor 之后的新消息；失败时回退全量 loadSession。 */
  async function syncCurrentSession() {
    if (!state.token) return
    const cursor = Number(state.syncCursor || 0)
    if (!cursor || !state.sessionId) {
      await loadSession()
      return
    }
    try {
      const limit = 200
      const data = await api(`/api/v1/sync?after=${encodeURIComponent(cursor)}&limit=${limit}`)
      if (!data?.ok) throw new Error('sync failed')
      const sid = data.session?.sessionId || data.sessionId || ''
      if (sid && state.sessionId && sid !== state.sessionId) {
        await loadSession()
        return
      }
      if (sid && !state.sessionId) state.sessionId = sid
      const incoming = Array.isArray(data.messages) ? data.messages : []
      // 超过一页说明中间还有，交给全量刷新保证不漏
      if (incoming.length >= limit) {
        await loadSession()
        return
      }
      const known = new Set(state.messages.map(m => m.id).filter(Boolean))
      const fresh = []
      for (const m of incoming) {
        if (!m || !m.id || known.has(m.id)) continue
        // 本地乐观消息 / WS 实时消息没有存储 id；用服务端版本替换，避免重复
        const idx = state.messages.findIndex(x => messagesLookSame(x, m))
        if (idx >= 0) {
          state.messages[idx] = m
          known.add(m.id)
          continue
        }
        fresh.push(m)
      }
      if (fresh.length) {
        state.messages.push(...fresh)
        state.messages = dedupeMessageList(state.messages)
        sortChatMessages(state.messages)
        renderMessages(state.messages)
        scheduleSessionCacheSave(400)
      }
      const nextCursor = Number(data.cursor || 0)
      if (Number.isFinite(nextCursor) && nextCursor > state.syncCursor) state.syncCursor = nextCursor
      if (typeof data.unread === 'number') setUnread(data.unread)
    } catch {
      await loadSession()
    }
  }

  async function flushOutbox() {
    if (!state.token) return
    const items = readOutbox()
    if (!items.length) return
    const remaining = []
    for (const item of items) {
      try {
        await api('/api/v1/session/message', {
          method: 'POST',
          body: {
            text: item.text || '',
            attachmentIds: item.attachmentIds || [],
            clientMessageId: item.clientMessageId,
          },
        })
      } catch {
        remaining.push(item)
      }
    }
    writeOutbox(remaining)
    if (remaining.length < items.length) refreshCurrentSessionSoon()
  }

  // ── native notifications ────────────────────────────────────────────────

  function notifyBridge() {
    return (typeof window !== 'undefined' && window.JarvisNative) || null
  }

  function notifyPreferred() {
    return read(KEYS.notify, '1') !== '0'
  }

  function syncNativeNotify() {
    const bridge = notifyBridge()
    if (!bridge || !state.url || !state.token) return
    try {
      bridge.configure(state.url, state.token, state.device, notifyPreferred())
    } catch {}
  }

  function syncChatVisible() {
    const bridge = notifyBridge()
    if (!bridge) return
    try {
      bridge.setChatVisible(document.visibilityState === 'visible' && document.hasFocus() && state.tab === 'chat')
    } catch {}
  }

  function nativePageReady() {
    try {
      const bridge = notifyBridge()
      if (bridge && typeof bridge.pageReady === 'function') bridge.pageReady()
    } catch {}
  }

  function versionParts(value) {
    return String(value || '').split(/[^0-9]+/).filter(Boolean).map(Number)
  }

  function versionNewer(candidate, current) {
    const a = versionParts(candidate)
    const b = versionParts(current)
    const length = Math.max(a.length, b.length)
    for (let i = 0; i < length; i++) {
      const left = a[i] || 0
      const right = b[i] || 0
      if (left > right) return true
      if (left < right) return false
    }
    return false
  }

  function refreshUpdateSection() {
    const bridge = notifyBridge()
    if (el.updateSection) el.updateSection.classList.toggle('hidden', !bridge)
    if (!bridge) return
    let current = ''
    try { current = bridge.getVersionName?.() || '' } catch {}
    if (el.appVersion) el.appVersion.textContent = current || '—'
    if (el.installUpdateBtn) el.installUpdateBtn.classList.add('hidden')
    if (el.updateStatus) el.updateStatus.textContent = ''
    return current
  }

  async function checkUpdate() {
    const bridge = notifyBridge()
    if (!bridge) return
    const current = refreshUpdateSection()
    if (el.updateStatus) el.updateStatus.textContent = '检查中…'
    try {
      const data = await api('/api/v1/app/version')
      state.updateInfo = data
      if (versionNewer(data.version, current)) {
        if (el.updateStatus) el.updateStatus.textContent = `发现 ${data.version}，点下方「下载安装包」`
        if (el.installUpdateBtn) el.installUpdateBtn.classList.remove('hidden')
      } else {
        if (el.updateStatus) el.updateStatus.textContent = '已是最新'
      }
    } catch (err) {
      if (el.updateStatus) el.updateStatus.textContent = `检查失败：${err.message}`
    }
  }

  function refreshNotifyStatus() {
    const bridge = notifyBridge()
    if (el.notifySection) el.notifySection.classList.toggle('hidden', !bridge)
    if (el.notifyToggle) el.notifyToggle.checked = notifyPreferred()
    if (!el.notifyStatus) return
    if (!bridge) {
      el.notifyStatus.textContent = '仅 App 内可用'
      return
    }
    try {
      if (!notifyPreferred()) el.notifyStatus.textContent = '已关闭'
      else if (!bridge.hasPermission()) el.notifyStatus.textContent = '系统权限未开启'
      else if (typeof bridge.isServiceRunning === 'function' && !bridge.isServiceRunning()) {
        el.notifyStatus.textContent = '已开启 · 后台服务未运行'
      } else {
        el.notifyStatus.textContent = '已开启 · 服务运行中'
      }
    } catch {
      el.notifyStatus.textContent = ''
    }
    if (el.batteryStatus) {
      try {
        el.batteryStatus.textContent = bridge.isIgnoringBatteryOptimizations()
          ? '已忽略（推荐）'
          : '未忽略'
      } catch {
        el.batteryStatus.textContent = '—'
      }
    }
    if (el.exactAlarmStatus) {
      try {
        el.exactAlarmStatus.textContent = typeof bridge.canScheduleExactAlarms === 'function'
          ? (bridge.canScheduleExactAlarms() ? '已允许（15 分钟看门狗准点）' : '未允许（看门狗可能延迟）')
          : '—'
      } catch {
        el.exactAlarmStatus.textContent = '—'
      }
    }
    if (el.listenerStatus) {
      try {
        el.listenerStatus.textContent = typeof bridge.hasNotificationListenerAccess === 'function'
          ? (bridge.hasNotificationListenerAccess() ? '已开启' : '未开启')
          : '—'
      } catch {
        el.listenerStatus.textContent = '—'
      }
    }
  }

  // ── config / setup ──────────────────────────────────────────────────────

  // 设备 ID 只用于消息路由：客户端生成并持久化，不提供给用户编辑。
  function newDeviceId() {
    try {
      const bytes = new Uint8Array(16)
      crypto.getRandomValues(bytes)
      return 'dev_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
    } catch {
      return 'dev_' + Math.random().toString(16).slice(2) + Date.now().toString(16)
    }
  }

  function initConfig() {
    const params = new URLSearchParams(location.search)
    const qOwner = params.get('ownerToken')
    const reset = params.get('reset') === '1'
    const savedOwner = read(KEYS.ownerToken, '')
    // 登录 token 只来自登录接口；共享访问令牌不再作为身份引导。
    if (qOwner && (!savedOwner || reset)) write(KEYS.ownerToken, qOwner)
    if (qOwner) {
      try { history.replaceState(null, '', location.pathname) } catch {}
    }
    state.url = (read(KEYS.url, '') || location.origin).replace(/\/+$/, '')
    state.token = read(KEYS.token, '')
    state.ownerToken = read(KEYS.ownerToken, '')
    // 旧设备名（owner/app-test）一律换成本机随机 ID；不再从 URL/用户输入读取。
    const savedDevice = read(KEYS.device, '')
    const invalidDevice = !savedDevice
      || savedDevice === 'owner'
      || savedDevice === 'app-test'
      || savedDevice.length < 8
    state.device = invalidDevice ? newDeviceId() : savedDevice
    write(KEYS.device, state.device)
    write(KEYS.url, state.url)
    syncNativeNotify()
  }

  function openSetup(error) {
    el.setupUrl.value = state.url || location.origin
    el.setupOwnerToken.value = state.ownerToken || ''
    el.setupError.textContent = error || ''
    el.setup.classList.remove('hidden')
    setTimeout(() => el.setupUrl.focus(), 50)
  }
  function closeSetup() { el.setup.classList.add('hidden') }

  function showLogin(error) {
    el.setup.classList.add('hidden')
    el.loginError.textContent = error || ''
    el.login.classList.remove('hidden')
  }
  function hideLogin() { el.login.classList.add('hidden') }

  async function doAuth(mode) {
    const nickname = (el.loginNickname.value || '').trim()
    const account = (el.loginUsername.value || '').trim()
    const password = el.loginPassword.value || ''
    if (mode === 'register' && !nickname) { el.loginError.textContent = '请填写昵称'; return }
    if (!account) { el.loginError.textContent = '请填写账号'; return }
    if (!password) { el.loginError.textContent = '请填写密码'; return }
    el.loginError.textContent = ''
    el.loginBtn.disabled = true
    el.registerBtn.disabled = true
    try {
      const body = mode === 'register'
        ? { nickname, account, password }
        : { account, password }
      const res = await fetch(`${state.url}/api/v1/auth/${mode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
      state.token = data.tokenId
      state.authFailed = false
      state.clientId = ''
      write(KEYS.token, state.token)
      syncNativeNotify()
      hideLogin()
      closeSetup()
      setStatus('连接中…', '')
      connect()
      loadMe()
      loadPersona()
      loadSession()
      showTab('chat')
      appendMessage({
        role: 'system',
        text: mode === 'register' ? '注册成功，已登录' : '登录成功',
        ts: new Date().toISOString(),
      })
    } catch (err) {
      el.loginError.textContent = err.message
    } finally {
      el.loginBtn.disabled = false
      el.registerBtn.disabled = false
    }
  }

  function logout() {
    state.token = ''
    state.ownerToken = ''
    state.clientId = ''
    state.me = null
    state.authFailed = false
    state.messages = []
    state.context = null
    state.persona = { loaded: false, content: '', statusStyle: 'auto', statusSuffix: '', presets: [] }
    renderPersonaSummary()
    renderContext(null)
    setUnread(0)
    remove(KEYS.token)
    remove(KEYS.ownerToken)
    remove(KEYS.sessionCache)
    try { const bridge = notifyBridge(); if (bridge) bridge.setEnabled(false) } catch {}
    if (state.ws) { try { state.ws.close() } catch {} state.ws = null }
    renderMessages([])
    renderConnection()
    setStatus('未登录', 'offline')
    showLogin('')
    showTab('chat')
  }

  el.loginBtn.addEventListener('click', () => doAuth('login'))
  el.registerBtn.addEventListener('click', () => doAuth('register'))
  el.loginPassword.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); doAuth('login') }
  })
  el.advancedSetup.addEventListener('click', () => {
    hideLogin()
    openSetup('')
  })
  el.setupBack.addEventListener('click', () => {
    el.setup.classList.add('hidden')
    if (!state.token) showLogin('')
  })
  el.logoutBtn.addEventListener('click', logout)

  el.setupSave.addEventListener('click', () => {
    const url = (el.setupUrl.value || '').trim().replace(/\/+$/, '')
    const ownerToken = (el.setupOwnerToken.value || '').trim()
    if (!/^https?:\/\//i.test(url)) { el.setupError.textContent = '地址要以 http:// 或 https:// 开头'; return }
    state.url = url
    state.ownerToken = ownerToken
    state.clientId = ''
    state.authFailed = false
    write(KEYS.url, state.url)
    write(KEYS.ownerToken, state.ownerToken)
    syncNativeNotify()
    closeSetup()
    renderConnection()
    if (state.token) {
      hideLogin()
      setStatus('连接中…', '')
      connect()
      loadMe()
      loadPersona()
      loadSession()
      showTab('chat')
    } else {
      showLogin('')
    }
  })

  el.editConnection.addEventListener('click', () => openSetup(''))
  el.reconnectBtn.addEventListener('click', reconnect)

  function openNicknameEditor() {
    if (!el.nicknameInput || !el.settingsNickname) return
    el.nicknameInput.value = state.me?.nickname || ''
    el.nicknameInput.classList.remove('hidden')
    el.settingsNickname.classList.add('hidden')
    if (el.editNickname) el.editNickname.classList.add('hidden')
    el.nicknameInput.focus()
    try { el.nicknameInput.select() } catch {}
  }
  function closeNicknameEditor() {
    if (el.nicknameInput) el.nicknameInput.classList.add('hidden')
    if (el.settingsNickname) el.settingsNickname.classList.remove('hidden')
    if (el.editNickname) el.editNickname.classList.remove('hidden')
  }
  async function saveNickname() {
    if (!el.nicknameInput || el.nicknameInput.classList.contains('hidden')) return
    const nickname = (el.nicknameInput.value || '').trim()
    if (!nickname) { toast('昵称不能为空'); el.nicknameInput.focus(); return }
    const current = state.me?.nickname || ''
    if (nickname === current) { closeNicknameEditor(); return }
    try {
      const data = await api('/api/v1/me', { method: 'PUT', body: { nickname } })
      if (state.me) state.me.nickname = data.nickname || nickname
      closeNicknameEditor()
      renderConnection()
      toast('昵称已更新')
    } catch (err) {
      toast(`修改失败：${err.message}`)
    }
  }
  el.editNickname?.addEventListener('click', openNicknameEditor)
  el.nicknameInput?.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); el.nicknameInput.blur() }
    else if (event.key === 'Escape') { event.preventDefault(); closeNicknameEditor() }
  })
  el.nicknameInput?.addEventListener('blur', () => { saveNickname() })

  // ── 助手名字 ───────────────────────────────────────────────────────────────
  function applyAssistantName(name) {
    const value = String(name || '').trim() || 'Jarvis'
    state.assistantName = value
    if (el.assistantName) el.assistantName.textContent = value
    if (el.settingsAssistantName) el.settingsAssistantName.textContent = value
    document.title = value
  }

  function openAssistantNameEditor() {
    if (!el.assistantNameInput || !el.settingsAssistantName) return
    el.assistantNameInput.value = state.assistantName || 'Jarvis'
    el.assistantNameInput.classList.remove('hidden')
    el.settingsAssistantName.classList.add('hidden')
    if (el.editAssistantName) el.editAssistantName.classList.add('hidden')
    el.assistantNameInput.focus()
    try { el.assistantNameInput.select() } catch {}
  }

  function closeAssistantNameEditor() {
    if (el.assistantNameInput) el.assistantNameInput.classList.add('hidden')
    if (el.settingsAssistantName) el.settingsAssistantName.classList.remove('hidden')
    if (el.editAssistantName) el.editAssistantName.classList.remove('hidden')
  }

  async function saveAssistantName() {
    if (!el.assistantNameInput || el.assistantNameInput.classList.contains('hidden')) return
    const name = (el.assistantNameInput.value || '').trim()
    if (!name) { toast('助手名字不能为空'); el.assistantNameInput.focus(); return }
    if (name === (state.assistantName || 'Jarvis')) { closeAssistantNameEditor(); return }
    try {
      const data = await api('/api/v1/settings', { method: 'PUT', body: { assistantName: name } })
      if (state.settings && data.settings) state.settings.assistantName = data.settings.assistantName
      applyAssistantName(name)
      closeAssistantNameEditor()
      toast('助手名字已更新')
    } catch (err) {
      toast(`修改失败：${err.message}`)
    }
  }

  el.editAssistantName?.addEventListener('click', openAssistantNameEditor)
  el.assistantNameInput?.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); el.assistantNameInput.blur() }
    else if (event.key === 'Escape') { event.preventDefault(); closeAssistantNameEditor() }
  })
  el.assistantNameInput?.addEventListener('blur', () => { saveAssistantName() })

  // ── 心情显示 ───────────────────────────────────────────────────────────────
  // 心情 = 文字状态 + -2~+2 的程度；前端用红→黄→绿渐变条表示好坏
  function moodEmoji(mood) {
    const m = Number(mood) || 0
    if (m >= 1.75) return '😻'
    if (m >= 1.1) return '😊'
    if (m >= 0.4) return '🙂'
    if (m > -0.4) return '😐'
    if (m > -1.1) return '😒'
    if (m > -1.75) return '😤'
    return '😠'
  }

  function moodLabel(mood) {
    const m = Number(mood) || 0
    if (m >= 1.75) return '超级开心'
    if (m >= 1.1) return '开心'
    if (m >= 0.4) return '平静愉快'
    if (m > -0.4) return '平静'
    if (m > -1.1) return '有点闷'
    if (m > -1.75) return '不爽'
    return '生气'
  }

  function specialEmoji(special) {
    if (/起床气|没睡好/.test(special)) return '😤'
    if (/睡眠|打断/.test(special)) return '😾'
    return '😤'
  }

  // -2 红 → 0 黄 → +2 绿，用来给边框和圆点上色
  function moodColor(mood) {
    const m = Math.max(-2, Math.min(2, Number(mood) || 0))
    const t = (m + 2) / 4
    const hue = Math.round(t * 120)
    return `hsl(${hue}, 52%, 42%)`
  }

  function renderMoodBadge(mood, special, energy, affection) {
    if (!el.moodBadge) return
    const m = Math.max(-2, Math.min(2, Number(mood) || 0))
    const rawSpecial = String(special || '').trim()
    const label = rawSpecial || moodLabel(m)
    const emoji = rawSpecial ? specialEmoji(rawSpecial) : moodEmoji(m)
    const degree = `${m >= 0 ? '+' : ''}${m.toFixed(1)}`
    const pct = Math.max(0, Math.min(100, ((m + 2) / 4) * 100))

    el.moodBadge.textContent = ''
    const text = document.createElement('span')
    text.className = 'mood-text'
    const emojiEl = document.createElement('span')
    emojiEl.className = 'mood-emoji'
    emojiEl.textContent = emoji
    const labelEl = document.createElement('span')
    labelEl.className = 'mood-label'
    labelEl.textContent = label
    const degreeEl = document.createElement('span')
    degreeEl.className = 'mood-degree'
    degreeEl.textContent = degree
    text.append(emojiEl, labelEl, degreeEl)

    const track = document.createElement('span')
    track.className = 'mood-track'
    const dot = document.createElement('span')
    dot.className = 'mood-dot'
    dot.style.left = `${pct}%`
    track.appendChild(dot)

    el.moodBadge.append(text, track)
    el.moodBadge.style.setProperty('--mood-color', moodColor(m))
    el.moodBadge.classList.toggle('mood-special', !!rawSpecial)
    el.moodBadge.classList.remove('hidden')
    const extra = []
    if (Number.isFinite(Number(energy))) extra.push(`精力 ${Math.round(Number(energy))}/100`)
    if (Number.isFinite(Number(affection))) extra.push(`亲密度 ${Math.round(Number(affection))}/100`)
    el.moodBadge.title = `当前心情：${label}（${degree}）${rawSpecial ? `｜特殊状态：${rawSpecial}` : ''}${extra.length ? `｜${extra.join('｜')}` : ''}`
  }

  async function loadMood() {
    if (!state.token || !el.moodBadge) return
    try {
      const data = await api('/api/v1/mood')
      renderMoodBadge(data.mood, data.special, data.energy, data.affection)
    } catch {
      // 心情只是装饰，失败不打扰
    }
  }

  setInterval(() => { loadMood() }, 60 * 1000)

  // ── API ─────────────────────────────────────────────────────────────────

  async function api(path, opts = {}) {
    if (!state.token) throw new Error('请先登录')
    const headers = {
      'Authorization': `Bearer ${state.token}`,
      'X-Device-Id': state.device,
      ...(opts.headers || {}),
    }
    if (state.ownerToken) headers['X-Owner-Token'] = state.ownerToken
    if (state.clientId) headers['X-Client-Id'] = state.clientId
    let body = opts.body
    if (body !== undefined && !(body instanceof Blob) && !opts.raw) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(body)
    }
    const res = await fetch(state.url + path, { method: opts.method || 'GET', headers, body })
    if (res.status === 401) {
      state.authFailed = true
      setStatus('登录失效', 'offline')
      showLogin('登录已失效，请重新登录')
      throw new Error('unauthorized')
    }
    const text = await res.text()
    let data = {}
    try { data = JSON.parse(text) } catch {}
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    return data
  }

  // ── WS ──────────────────────────────────────────────────────────────────

  function wsUrl() {
    const base = state.url.replace(/^http/i, 'ws')
    let url = `${base}/ws?token=${encodeURIComponent(state.token)}&device=${encodeURIComponent(state.device)}`
    if (state.ownerToken) url += `&ownerToken=${encodeURIComponent(state.ownerToken)}`
    return url
  }

  function connect() {
    if (!state.token) { setStatus('未登录', 'offline'); showLogin(''); return }
    if (state.authFailed) { setStatus('令牌无效', 'offline'); return }
    if (state.ws && (state.ws.readyState === 0 || state.ws.readyState === 1)) return
    setStatus('连接中…', '')
    let ws
    try { ws = new WebSocket(wsUrl()) } catch { setStatus('地址不合法', 'offline'); return }
    state.ws = ws
    ws.onopen = () => {
      state.retry = 0
      setStatus('在线', 'online')
    }
    ws.onmessage = event => {
      // 旧连接被替换后，迟到的事件不能再处理，否则同一条回复会重复入列表。
      if (state.ws !== ws) return
      let msg
      try { msg = JSON.parse(event.data) } catch { return }
      handleEvent(msg)
    }
    ws.onclose = event => {
      // 已经切换到新连接时，旧连接的 onclose 不能把 state.ws 清空。
      if (state.ws !== ws) return
      state.ws = null
      state.clientId = ''
      if (event && event.code === 4401) {
        state.authFailed = true
        setStatus('登录失效', 'offline')
        showLogin('登录已失效，请重新登录')
        return
      }
      setStatus('已断开', 'offline')
      scheduleReconnect()
    }
    ws.onerror = () => setStatus('连接失败', 'offline')
  }

  function reconnect() {
    state.authFailed = false
    if (state.ws) { try { state.ws.close() } catch {} state.ws = null }
    state.clientId = ''
    setStatus('连接中…', '')
    connect()
  }

  function scheduleReconnect() {
    if (!state.token || state.authFailed) return
    state.retry = Math.min(state.retry + 1, 6)
    const delay = Math.min(1000 * Math.pow(1.6, state.retry), 15000)
    setTimeout(() => { if (!state.ws) connect() }, delay)
  }

  setInterval(() => {
    if (state.ws && state.ws.readyState === 1) {
      try { state.ws.send(JSON.stringify({ type: 'ping' })) } catch {}
    } else if (!state.ws && state.token && !state.authFailed) {
      connect()
    }
  }, 25000)

  // 同一条 WS 事件可能从多条残留连接重复到达；以 id / 时间戳+正文去重。
  // WS 的 assistant/file 事件不带存储消息的 id，增量同步带回的版本 id 不同；
  // 合并时按「角色 + 正文/文件 + 时间近似」去重，避免同一回复出现两次。
  function messagesLookSame(a, b) {
    if (!a || !b) return false
    if (a.id && b.id && a.id === b.id) return true
    // 两条都已经是服务端持久化消息（都有 seq）时，同文也可能是不同时段的重复回复，
    // 不能只凭正文判重；只处理「本地临时消息 vs 服务端版本」这一种情况。
    if (Number.isInteger(a.seq) && Number.isInteger(b.seq)) return false
    const af = a.file || null
    const bf = b.file || null
    if (af || bf) {
      if (!af || !bf) return false
      if (af.id && bf.id && af.id === bf.id) return true
      if (af.url && bf.url && af.url === bf.url) return true
      const aKey = `${af.name || ''}|${af.size || ''}`
      const bKey = `${bf.name || ''}|${bf.size || ''}`
      if (aKey !== '|' && aKey === bKey) {
        return Math.abs((Date.parse(a.ts || '') || 0) - (Date.parse(b.ts || '') || 0)) < 120000
      }
      return false
    }
    const at = String(a.text || '').trim()
    const bt = String(b.text || '').trim()
    if (!at || at !== bt) return false
    if (a.role !== b.role) return false
    const gap = Math.abs((Date.parse(a.ts || '') || 0) - (Date.parse(b.ts || '') || 0))
    return gap < 120000
  }

  function isDuplicateWsEvent(key) {
    if (!key) return false
    if (state.wsSeen.has(key)) return true
    state.wsSeen.add(key)
    if (state.wsSeen.size > 300) {
      const oldest = state.wsSeen.values().next().value
      state.wsSeen.delete(oldest)
    }
    return false
  }

  function handleEvent(msg) {
    if (!msg || !msg.type) return
    if (msg.type === 'hello') {
      state.clientId = msg.clientId || ''
      setOwnerChip(!!msg.owner)
      // WS 只负责实时；重连后从服务端补拉当前会话，避免漏消息。
      refreshCurrentSessionSoon()
      flushOutbox().catch(() => {})
      refreshApprovals().catch(() => {})
      return
    }
    if (msg.type === 'context') {
      renderContext(msg.context)
      return
    }
    if (msg.type === 'turn_status' && msg.state) {
      setRunStatus(msg)
      return
    }
    if (msg.type === 'subagent_status') {
      const active = Array.isArray(msg.active) ? msg.active : []
      state.subagentActive = new Set(active.map((t) => String((t && t.taskId) || '')).filter(Boolean))
      renderSubagentStatus()
      return
    }
    if (msg.type === 'subagent_task' && msg.task) {
      const id = String(msg.task.taskId || '')
      const st = String(msg.task.status || '')
      if (id) {
        if (st === 'queued' || st === 'running') state.subagentActive.add(id)
        else state.subagentActive.delete(id)
      }
      renderSubagentStatus()
      return
    }
    if (msg.type === 'native_tool_call') {
      handleNativeToolCall(msg)
      return
    }
    if (msg.type === 'approval_request' && msg.approval?.id) {
      upsertApproval(msg.approval)
      return
    }
    if (msg.type === 'assistant' && msg.text) {
      const key = msg.id
        ? `assistant:${msg.id}`
        : (msg.timestamp ? `assistant:${msg.timestamp}|${msg.text}` : '')
      if (isDuplicateWsEvent(key)) return
      clearTyping()
      const ts = msg.timestamp || new Date().toISOString()
      // 增量同步可能已经把同一条回复写进列表，这里再兜一层
      if (state.messages.some(m => messagesLookSame(m, { role: 'bot', text: msg.text, ts }))) return
      appendMessage({ role: 'bot', text: msg.text, ts, tag: msg.tag || '', cronSummary: msg.cronSummary || '' })
      refreshContext()
      if (state.tab === 'chat' && document.visibilityState === 'visible') markReadSoon()
      else setUnread(state.unread + 1)
      return
    }
    if (msg.type === 'file') {
      // 回合进行中也可能发文件，不能因此清掉运行状态。
      const key = msg.id
        ? `file:${msg.id}`
        : (msg.timestamp ? `file:${msg.timestamp}|${msg.url || msg.fileName || ''}` : '')
      if (isDuplicateWsEvent(key)) return
      const file = {
        id: msg.id,
        name: msg.fileName,
        url: msg.url,
        kind: msg.kind || (msg.isImage ? 'image' : 'file'),
        isImage: !!msg.isImage,
        size: msg.size,
      }
      const ts = msg.timestamp || new Date().toISOString()
      if (state.messages.some(m => messagesLookSame(m, { role: 'bot', file, ts }))) return
      rememberLocalFile({ ...file, ts })
      appendMessage({ role: 'bot', file, ts })
      if (state.tab === 'chat' && document.visibilityState === 'visible') markReadSoon()
      else setUnread(state.unread + 1)
      return
    }
    if (msg.type === 'notice' && msg.text) {
      // Owner 状态用顶栏标记表示，不再刷会话
      if (String(msg.text).includes('Owner 权限已启用')) return
      appendMessage({ role: 'system', text: msg.text, ts: new Date().toISOString() })
      return
    }
    if (msg.type === 'error' && msg.text) {
      clearTyping()
      appendMessage({ role: 'system', text: msg.text, ts: new Date().toISOString() })
    }
  }

  function nativeToolResult(requestId, result) {
    try {
      if (state.ws && state.ws.readyState === 1) {
        state.ws.send(JSON.stringify({ type: 'native_tool_result', requestId, ...result }))
      }
    } catch {}
  }

  function handleNativeToolCall(msg) {
    const requestId = String(msg?.requestId || '')
    if (!requestId) return
    const tool = String(msg?.tool || '')
    const args = (msg?.args && typeof msg.args === 'object') ? msg.args : {}
    const bridge = notifyBridge()
    let result = { ok: false, error: '当前环境不支持手机原生工具' }

    try {
      if (tool === 'android_notification') {
        if (!bridge || typeof bridge.sendNotification !== 'function') {
          result = { ok: false, error: '需要 Android App 0.2.4+ 才能发送通知' }
        } else {
          const title = String(args.title || 'Jarvis').slice(0, 80)
          const body = String(args.body || '').slice(0, 500)
          if (!body) {
            result = { ok: false, error: '通知内容不能为空' }
          } else {
            const sent = !!bridge.sendNotification(title, body)
            result = sent
              ? { ok: true, result: { delivered: true } }
              : { ok: false, error: '通知权限未开启或发送失败' }
          }
        }
      } else if (tool === 'android_alarm') {
        const action = String(args.action || 'set')
        if (action === 'probe') {
          if (!bridge || typeof bridge.probeAlarm !== 'function') {
            result = { ok: false, error: '需要更新 Android App 到 0.2.8 才能使用闹钟探针' }
          } else {
            let text = ''
            try { text = String(bridge.probeAlarm() || '') } catch (err) { text = `error:${err?.message || 'bridge'}` }
            let autoState = ''
            try {
              if (typeof bridge.isAlarmAutoConfirmEnabled === 'function') {
                autoState = bridge.isAlarmAutoConfirmEnabled() ? '已开启' : '未开启'
              }
            } catch (err) {}
            result = text.startsWith('error:')
              ? { ok: false, error: `闹钟探针失败：${text.slice(6)}` }
              : {
                ok: true,
                result: {
                  delivered: true,
                  text: (text || 'ok:empty') + (autoState ? `\n无障碍自动确认: ${autoState}` : ''),
                },
              }
          }
        } else if (action === 'dump_ui') {
          if (!bridge || typeof bridge.dumpAlarmUi !== 'function') {
            result = { ok: false, error: '需要更新 Android App 到 0.3.0 才能读取时钟界面结构' }
          } else {
            let text = ''
            try { text = String(bridge.dumpAlarmUi() || '') } catch (err) { text = `error:${err?.message || 'bridge'}` }
            if (text.startsWith('error:accessibility_not_running')) {
              result = { ok: false, error: '无障碍自动确认服务未开启，请先在系统设置里开启 Jarvis 的无障碍服务' }
            } else if (text.startsWith('error:')) {
              result = { ok: false, error: '当前没有可读取的时钟窗口，请先让时钟界面弹出来' }
            } else {
              result = { ok: true, result: { delivered: true, text } }
            }
          }
        } else if (action === 'inspect_manifest') {
          if (!bridge || typeof bridge.inspectClockManifest !== 'function') {
            result = { ok: false, error: '需要更新 Android App 到 0.3.1 才能读取时钟 manifest' }
          } else {
            let text = ''
            try { text = String(bridge.inspectClockManifest() || '') } catch (err) { text = `error:${err?.message || 'bridge'}` }
            result = text.startsWith('error:')
              ? { ok: false, error: `读取时钟 manifest 失败：${text.slice(6)}` }
              : { ok: true, result: { delivered: true, text } }
          }
        } else if (action === 'query_action') {
          if (!bridge || typeof bridge.queryClockAction !== 'function') {
            result = { ok: false, error: '需要更新 Android App 到 0.3.1 才能查询 action' }
          } else {
            const intentAction = String(args.intentAction || '')
            if (!intentAction) {
              result = { ok: false, error: '缺少 intentAction' }
            } else {
              let text = ''
              try { text = String(bridge.queryClockAction(intentAction) || '') } catch (err) { text = `error:${err?.message || 'bridge'}` }
              result = text.startsWith('error:')
                ? { ok: false, error: `查询失败：${text.slice(6)}` }
                : { ok: true, result: { delivered: true, text } }
            }
          }
        } else if (action === 'send_broadcast') {
          if (!bridge || typeof bridge.sendAlarmBroadcast !== 'function') {
            result = { ok: false, error: '需要更新 Android App 到 0.3.1 才能发送广播' }
          } else {
            const intentAction = String(args.intentAction || '')
            const hour = Number(args.hour)
            const minute = Number(args.minute)
            if (!intentAction) {
              result = { ok: false, error: '缺少 intentAction' }
            } else if (!Number.isInteger(hour) || hour < 0 || hour > 23
              || !Number.isInteger(minute) || minute < 0 || minute > 59) {
              result = { ok: false, error: '闹钟时间不合法' }
            } else {
              const label = String(args.label || 'Jarvis 闹钟').slice(0, 80)
              const vibrate = args.vibrate !== false
              let outcome = ''
              try {
                outcome = String(bridge.sendAlarmBroadcast(intentAction, hour, minute, label, vibrate) || '')
              } catch (err) {
                outcome = `error:${err?.message || 'bridge'}`
              }
              if (outcome.startsWith('ok')) {
                result = {
                  ok: true,
                  result: { delivered: true, text: `已发送广播 ${intentAction}（目标：系统时钟）` },
                }
              } else {
                const reason = outcome.startsWith('error:') ? outcome.slice(6) : outcome
                result = { ok: false, error: `发送失败：${reason || '未知错误'}` }
              }
            }
          }
        } else if (action === 'inspect_permissions') {
          if (!bridge || typeof bridge.inspectClockPermissions !== 'function') {
            result = { ok: false, error: '需要更新 Android App 到 0.3.2 才能读取时钟权限' }
          } else {
            let text = ''
            try { text = String(bridge.inspectClockPermissions() || '') } catch (err) { text = `error:${err?.message || 'bridge'}` }
            result = text.startsWith('error:')
              ? { ok: false, error: `读取权限失败：${text.slice(6)}` }
              : { ok: true, result: { delivered: true, text } }
          }
        } else if (action === 'inspect_components') {
          if (!bridge || typeof bridge.inspectClockComponents !== 'function') {
            result = { ok: false, error: '需要更新 Android App 到 0.3.3 才能读取组件清单' }
          } else {
            let text = ''
            try { text = String(bridge.inspectClockComponents() || '') } catch (err) { text = `error:${err?.message || 'bridge'}` }
            result = text.startsWith('error:')
              ? { ok: false, error: `读取组件清单失败：${text.slice(6)}` }
              : { ok: true, result: { delivered: true, text } }
          }
        } else if (action === 'permission_info') {
          if (!bridge || typeof bridge.clockPermissionInfo !== 'function') {
            result = { ok: false, error: '需要更新 Android App 到 0.3.3 才能查询权限' }
          } else {
            const permission = String(args.permission || '')
            if (!permission) {
              result = { ok: false, error: '缺少 permission' }
            } else {
              let text = ''
              try { text = String(bridge.clockPermissionInfo(permission) || '') } catch (err) { text = `error:${err?.message || 'bridge'}` }
              result = text.startsWith('error:')
                ? { ok: false, error: `查询权限失败：${text.slice(6)}` }
                : { ok: true, result: { delivered: true, text } }
            }
          }
        } else if (action === 'resolve_provider') {
          if (!bridge || typeof bridge.resolveClockProvider !== 'function') {
            result = { ok: false, error: '需要更新 Android App 到 0.3.2 才能查询时钟 provider' }
          } else {
            const authority = String(args.authority || '')
            if (!authority) {
              result = { ok: false, error: '缺少 authority' }
            } else {
              let text = ''
              try { text = String(bridge.resolveClockProvider(authority) || '') } catch (err) { text = `error:${err?.message || 'bridge'}` }
              result = text.startsWith('error:')
                ? { ok: false, error: `查询 provider 失败：${text.slice(6)}` }
                : { ok: true, result: { delivered: true, text } }
            }
          }
        } else if (action === 'try_component') {
          if (!bridge || typeof bridge.tryAlarmComponent !== 'function') {
            result = { ok: false, error: '需要更新 Android App 到 0.2.8 才能定向尝试闹钟组件' }
          } else {
            const component = String(args.component || '')
            const hour = Number(args.hour)
            const minute = Number(args.minute)
            if (!component.includes('/')) {
              result = { ok: false, error: '缺少 component（格式：包名/Activity 全名）' }
            } else if (!Number.isInteger(hour) || hour < 0 || hour > 23
              || !Number.isInteger(minute) || minute < 0 || minute > 59) {
              result = { ok: false, error: '闹钟时间不合法' }
            } else {
              const label = String(args.label || 'Jarvis 闹钟').slice(0, 80)
              const vibrate = args.vibrate !== false
              const skipUi = args.skipUi !== false
              const skipUiMode = String(args.skipUiMode || 'boolean')
              const customAction = String(args.intentAction || '')
              let outcome = ''
              try {
                outcome = String(
                  bridge.tryAlarmComponent(component, customAction, hour, minute, label, vibrate, skipUi, skipUiMode) || '',
                )
              } catch (err) {
                outcome = `error:${err?.message || 'bridge'}`
              }
              if (outcome.startsWith('ok')) {
                result = {
                  ok: true,
                  result: {
                    delivered: true,
                    text: `已把新建闹钟请求交给 ${component}（skipUi=${skipUi}，模式=${skipUiMode}）`,
                  },
                }
              } else {
                const reason = outcome.startsWith('error:') ? outcome.slice(6) : outcome
                const message = reason === 'not_clock_package' ? '目标不是已知时钟包'
                  : reason === 'bad_component' ? '组件名格式不对'
                    : reason === 'invalid_time' ? '闹钟时间不合法'
                      : `尝试失败：${reason || '未知错误'}`
                result = { ok: false, error: message }
              }
            }
          }
        } else if (!bridge || typeof bridge.setAlarm !== 'function') {
          result = { ok: false, error: '需要更新 Android App 到 0.2.5 才能设置闹钟' }
        } else {
          const hour = Number(args.hour)
          const minute = Number(args.minute)
          if (!Number.isInteger(hour) || hour < 0 || hour > 23
            || !Number.isInteger(minute) || minute < 0 || minute > 59) {
            result = { ok: false, error: '闹钟时间不合法' }
          } else {
            const label = String(args.label || 'Jarvis 闹钟').slice(0, 80)
            const vibrate = args.vibrate !== false
            let outcome = ''
            try {
              outcome = String(bridge.setAlarm(hour, minute, label, vibrate) || '')
            } catch (err) {
              outcome = `error:${err?.message || 'bridge'}`
            }
            if (outcome.startsWith('ok')) {
              const by = outcome.length > 2 ? outcome.slice(3) : ''
              result = {
                ok: true,
                result: {
                  delivered: true,
                  text: by ? `已交给系统时钟设置闹钟（${by}）` : '已交给系统时钟设置闹钟',
                },
              }
            } else if (outcome === 'duplicate') {
              result = { ok: true, result: { delivered: true, duplicate: true, text: '这个闹钟刚刚已经设置过了' } }
            } else if (outcome === 'opened') {
              result = {
                ok: true,
                result: {
                  delivered: false,
                  needsConfirmation: true,
                  text: '系统时钟不支持静默设置，已打开闹钟界面，请确认',
                },
              }
            } else {
              const reason = outcome.startsWith('error:') ? outcome.slice(6) : outcome
              const message = reason === 'invalid_time' ? '闹钟时间不合法'
                : reason === 'no_alarm_app' ? '手机上没有找到可用的系统时钟'
                  : reason === 'no_context' ? '缺少 Android 上下文'
                    : `设置闹钟失败：${reason || '未知错误'}`
              result = { ok: false, error: message }
            }
          }
        }
      } else if (tool === 'android_location') {
        if (!bridge || typeof bridge.getLocationText !== 'function') {
          result = { ok: false, error: '需要更新 Android App 到 0.3.4 才能获取手机定位' }
        } else {
          const fresh = args.fresh === true
          let text = ''
          try {
            text = String(bridge.getLocationText(fresh) || '')
          } catch (err) {
            text = `error:${err?.message || 'bridge'}`
          }
          if (text.startsWith('error:')) {
            const reason = text.slice(6)
            const message = reason === 'permission_denied' ? '定位权限未授予，请打开 Jarvis App 并允许定位权限'
              : reason === 'no_location' ? '暂时拿不到位置（定位服务可能关闭或没有信号）'
                : reason === 'no_location_service' ? '系统定位服务不可用'
                  : `获取定位失败：${reason || '未知错误'}`
            result = { ok: false, error: message }
          } else {
            result = { ok: true, result: { delivered: true, text } }
          }
        }
      } else if (tool === 'android_sms') {
        if (!bridge || typeof bridge.listSms !== 'function') {
          result = { ok: false, error: '需要更新 Android App 到 0.3.5 才能读取短信' }
        } else {
          const smsAction = String(args.action || 'list')
          let text = ''
          try {
            if (smsAction === 'search') {
              text = String(bridge.searchSms(String(args.keyword || ''), Number(args.limit) || 10) || '')
            } else if (smsAction === 'read') {
              text = String(bridge.readSms(Number(args.id) || 0) || '')
            } else {
              text = String(bridge.listSms(Number(args.limit) || 10, String(args.folder || '')) || '')
            }
          } catch (err) {
            text = `error:${err?.message || 'bridge'}`
          }
          if (text.startsWith('error:')) {
            const reason = text.slice(6)
            const message = reason === 'permission_denied' ? '短信权限未授予，请打开 Jarvis App 并允许读取短信'
              : `读取短信失败：${reason || '未知错误'}`
            result = { ok: false, error: message }
          } else {
            result = { ok: true, result: { delivered: true, text } }
          }
        }
      } else if (tool === 'android_app_status') {
        if (!bridge) {
          result = { ok: false, error: '需要更新 Android App 到 0.3.9 才能查看 App 状态' }
        } else {
          try {
            const version = typeof bridge.getVersionName === 'function' ? String(bridge.getVersionName() || '') : ''
            const parts = [
              `Jarvis App：${version || '未知版本'}（网页通道）`,
              `通知监听（通知使用权）：${typeof bridge.hasNotificationListenerAccess === 'function'
                ? (bridge.hasNotificationListenerAccess() ? '已开启' : '未开启') : '未知（App 版本过旧）'}`,
              `系统通知权限：${typeof bridge.hasPermission === 'function'
                ? (bridge.hasPermission() ? '已开启' : '未开启') : '未知'}`,
              `短信权限：${typeof bridge.hasSmsPermission === 'function'
                ? (bridge.hasSmsPermission() ? '已开启' : '未开启') : '未知'}`,
              `定位权限：${typeof bridge.hasLocationPermission === 'function'
                ? (bridge.hasLocationPermission() ? '已开启' : '未开启') : '未知'}`,
              `后台通知服务：${typeof bridge.isServiceRunning === 'function'
                ? (bridge.isServiceRunning() ? '运行中' : '未运行') : '未知'}`,
            ]
            result = { ok: true, result: { delivered: true, text: parts.join('\n') } }
          } catch (err) {
            result = { ok: false, error: `读取 App 状态失败：${err?.message || '未知错误'}` }
          }
        }
      } else {
        result = { ok: false, error: `不支持的原生工具：${tool}` }
      }
    } catch (err) {
      result = { ok: false, error: err?.message || String(err) }
    }

    nativeToolResult(requestId, result)
  }

  // ── 管理员授权（远程审批） ────────────────────────────────────────────────

  function upsertApproval(approval) {
    if (!approval?.id) return
    state.approvals.set(approval.id, approval)
    renderApprovalModal()
  }

  function renderApprovalModal() {
    if (!el.approvalModal) return
    const now = Date.now()
    for (const [id, item] of state.approvals) {
      const exp = Date.parse(item?.expiresAt || '') || 0
      if (exp && exp <= now) state.approvals.delete(id)
    }
    const next = [...state.approvals.values()]
      .sort((a, b) => (Date.parse(a.expiresAt || '') || 0) - (Date.parse(b.expiresAt || '') || 0))[0]
    if (!next) {
      state.activeApprovalId = ''
      el.approvalModal.classList.add('hidden')
      return
    }
    state.activeApprovalId = next.id
    el.approvalSummary.textContent = next.summary || '（未提供说明）'
    el.approvalCommand.textContent = next.command || ''
    el.approvalAllow.disabled = false
    el.approvalDeny.disabled = false
    el.approvalModal.classList.remove('hidden')
  }

  async function refreshApprovals() {
    try {
      const data = await api('/api/v1/admin/approvals')
      const list = Array.isArray(data?.approvals) ? data.approvals : []
      state.approvals.clear()
      for (const item of list) {
        if (item?.id) state.approvals.set(item.id, item)
      }
      renderApprovalModal()
    } catch {}
  }

  async function decideApproval(decision) {
    const id = state.activeApprovalId
    if (!id || state.approvalBusy) return
    state.approvalBusy = true
    if (el.approvalAllow) el.approvalAllow.disabled = true
    if (el.approvalDeny) el.approvalDeny.disabled = true
    try {
      await api(`/api/v1/admin/approvals/${encodeURIComponent(id)}/decide`, {
        method: 'POST',
        body: { decision },
      })
      state.approvals.delete(id)
      toast(decision === 'allow' ? '已允许执行' : '已拒绝')
    } catch (err) {
      toast(`提交失败：${err.message}`)
      await refreshApprovals()
    } finally {
      state.approvalBusy = false
      renderApprovalModal()
    }
  }

  // ── 任务栏（日程 + 定时任务）────────────────────────────────────────────

  function taskPad(n) { return String(n).padStart(2, '0') }

  function toLocalInputValue(iso) {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    return `${d.getFullYear()}-${taskPad(d.getMonth() + 1)}-${taskPad(d.getDate())}T${taskPad(d.getHours())}:${taskPad(d.getMinutes())}`
  }

  function formatTaskTime(iso) {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return String(iso || '')
    return `${taskPad(d.getMonth() + 1)}-${taskPad(d.getDate())} ${taskPad(d.getHours())}:${taskPad(d.getMinutes())}`
  }

  function scheduleStatusText(s, now) {
    if (s.status === 'done') return s.confirmSource === 'timeout' ? '视为完成' : '已完成'
    if (s.status === 'cancelled') return '已取消'
    if (s.status === 'unconfirmed') return '未确定'
    if (s.status === 'pending') {
      const start = new Date(s.startAt).getTime()
      if (start < now) return '待完成'
      if (s.reminderSentAt) return '已提醒'
      return '待提醒'
    }
    return s.status || ''
  }

  function isActiveSchedule(s, now) {
    if (s.status === 'unconfirmed') return !s.confirmStoppedAt && s.confirmSource !== 'legacy'
    return s.status === 'pending' && Date.parse(s.startAt) >= now - 5 * 60000
  }

  async function loadTasks() {
    if (state.tasksLoading) return
    state.tasksLoading = true
    try {
      const data = await api('/api/v1/tasks')
      state.tasks = data
      renderTasks()
    } catch (err) {
      el.scheduleList.textContent = `加载失败：${err.message}`
    } finally {
      state.tasksLoading = false
    }
  }

  function renderTasks() {
    const data = state.tasks
    if (!data) return
    const now = Date.parse(data.now) || Date.now()
    const schedules = data.schedules || []
    const crons = data.crons || []
    if (el.scheduleSummary) {
      const upcomingCount = schedules.filter(s => isActiveSchedule(s, now)).length
      el.scheduleSummary.textContent = upcomingCount ? `${upcomingCount} 条待办日程` : '暂无待办日程'
    }
    if (el.cronSummary) {
      const activeCrons = crons.filter(c => c.enabled).length
      el.cronSummary.textContent = activeCrons ? `${activeCrons} 个定时任务启用` : '定时任务未启用'
    }
    renderScheduleList(schedules, now)
    renderCronList(crons)
  }

  function renderScheduleList(items, now) {
    el.scheduleList.textContent = ''
    if (!items.length) {
      const empty = document.createElement('div')
      empty.className = 'task-empty'
      empty.textContent = '还没有日程，点右上角「＋ 日程」新建一条'
      el.scheduleList.appendChild(empty)
      return
    }
    const upcoming = items
      .filter(s => isActiveSchedule(s, now))
      .sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt))
    const upcomingIds = new Set(upcoming.map(s => s.id))
    const rest = items
      .filter(s => !upcomingIds.has(s.id))
      .sort((a, b) => Date.parse(b.startAt) - Date.parse(a.startAt))

    for (const s of upcoming) el.scheduleList.appendChild(buildScheduleCard(s, now))
    if (rest.length) {
      const details = document.createElement('details')
      details.className = 'task-more'
      const summary = document.createElement('summary')
      summary.textContent = `更早的日程（${rest.length}）`
      details.appendChild(summary)
      for (const s of rest.slice(0, 30)) details.appendChild(buildScheduleCard(s, now))
      el.scheduleList.appendChild(details)
    }
    requestAnimationFrame(() => setupNotesClamp(el.scheduleList))
  }

  function scheduleStatusClass(s, now) {
    if (s.status === 'done') return s.confirmSource === 'timeout' ? 'is-unconfirmed' : 'is-done'
    if (s.status === 'cancelled') return 'is-cancelled'
    if (s.status === 'unconfirmed') return 'is-unconfirmed'
    if (s.status === 'pending') {
      if (new Date(s.startAt).getTime() < now) return 'is-overdue'
      if (s.reminderSentAt) return 'is-reminded'
      return 'is-pending'
    }
    return 'is-pending'
  }

  function scheduleDateParts(iso) {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return { date: '--', time: '' }
    const nowY = new Date().getFullYear()
    const date = d.getFullYear() === nowY
      ? `${taskPad(d.getMonth() + 1)}-${taskPad(d.getDate())}`
      : `${d.getFullYear()}-${taskPad(d.getMonth() + 1)}-${taskPad(d.getDate())}`
    return { date, time: `${taskPad(d.getHours())}:${taskPad(d.getMinutes())}` }
  }

  function setupNotesClamp(root) {
    for (const notes of root.querySelectorAll('.task-notes')) {
      if (notes.dataset.clampChecked === '1') continue
      if (notes.classList.contains('expanded')) continue
      if (!notes.clientHeight) continue
      notes.dataset.clampChecked = '1'
      if (notes.scrollHeight <= notes.clientHeight + 2) continue
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'task-notes-toggle'
      btn.dataset.act = 'notes-toggle'
      btn.textContent = '展开全文'
      notes.insertAdjacentElement('afterend', btn)
    }
  }

  function buildScheduleCard(s, now) {
    const status = s.status || 'pending'
    const overdue = status === 'pending' && new Date(s.startAt).getTime() < now
    const settled = status === 'done' || status === 'cancelled' || (status === 'unconfirmed' && !!s.confirmStoppedAt)
    const card = document.createElement('div')
    card.className = 'task-card sched-card'
      + (settled ? ' done is-' + status : (status === 'unconfirmed' ? ' is-unconfirmed' : ''))
      + (overdue ? ' is-overdue' : '')
      + (s.priority === 'high' ? ' priority-high' : '')

    const main = document.createElement('div')
    main.className = 'sched-main'

    const when = document.createElement('div')
    when.className = 'sched-when'
    const { date, time } = scheduleDateParts(s.startAt)
    const dateEl = document.createElement('span')
    dateEl.className = 'sched-date'
    dateEl.textContent = date
    const timeEl = document.createElement('span')
    timeEl.className = 'sched-time'
    timeEl.textContent = time || '--:--'
    when.append(dateEl, timeEl)

    const content = document.createElement('div')
    content.className = 'sched-content'

    const head = document.createElement('div')
    head.className = 'task-card-head'
    const title = document.createElement('span')
    title.className = 'task-title'
    title.textContent = s.title || '（无标题）'
    const st = document.createElement('span')
    st.className = 'task-status ' + scheduleStatusClass(s, now)
    st.textContent = scheduleStatusText(s, now)
    head.append(title, st)

    const meta = document.createElement('div')
    meta.className = 'task-meta'
    if (s.priority === 'high') {
      const flag = document.createElement('span')
      flag.className = 'task-flag'
      flag.textContent = '重要'
      meta.append(flag, ' · ')
    }
    const remind = Number(s.remindBeforeMinutes) || 0
    meta.append(remind > 0 ? `提前 ${remind} 分钟提醒` : '准时提醒')
    content.append(head, meta)

    if (s.expectedDoneAt) {
      const exp = document.createElement('div')
      exp.className = 'task-meta task-expect'
      const parts = [`预计完成 ${formatTaskTime(s.expectedDoneAt)}`]
      if (s.status === 'unconfirmed') {
        parts.push(`已询问 ${Number(s.confirmCount) || 0}/3 次`)
        if (s.confirmStoppedAt) parts.push('已停止询问')
        else if (s.nextConfirmAt) parts.push(`下次 ${formatTaskTime(s.nextConfirmAt)}`)
      }
      exp.textContent = parts.join(' · ')
      content.appendChild(exp)
    }

    if (s.notes) {
      const notes = document.createElement('div')
      notes.className = 'task-notes'
      notes.textContent = s.notes
      content.appendChild(notes)
    }
    if (s.outcome) {
      const oc = document.createElement('div')
      oc.className = 'task-outcome'
      oc.textContent = `结果：${s.outcome}`
      content.appendChild(oc)
    }

    main.append(when, content)

    const actions = document.createElement('div')
    actions.className = 'task-actions'
    const mk = (label, act, cls) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'task-btn' + (cls ? ' ' + cls : '')
      b.dataset.act = act
      b.dataset.id = s.id
      b.textContent = label
      actions.appendChild(b)
    }
    mk('编辑', 'schedule-edit')
    if (status === 'pending' || (status === 'unconfirmed' && !s.confirmStoppedAt)) {
      mk('完成', 'schedule-done', 'primary')
    }
    mk('删除', 'schedule-delete', 'danger')
    card.append(main, actions)
    return card
  }

  function renderCronList(items) {
    el.cronList.textContent = ''
    if (!items.length) {
      const empty = document.createElement('div')
      empty.className = 'task-empty'
      empty.textContent = '还没有定时任务，点右上角「＋ 定时任务」新建一条'
      el.cronList.appendChild(empty)
      return
    }
    for (const c of items) el.cronList.appendChild(buildCronCard(c))
  }

  function cronLastText(last) {
    if (!last) return '暂无记录'
    const time = formatTaskTime(last.at)
    if (last.isError) return `${time} · 失败`
    if (last.silent) return `${time} · 静默（无提醒）`
    const text = String(last.text || '').replace(/\s+/g, ' ').trim()
    return `${time} · ${text.length > 120 ? text.slice(0, 120) + '…' : text}`
  }

  function buildCronCard(c) {
    const card = document.createElement('div')
    card.className = 'task-card cron-card' + (c.enabled ? '' : ' off')

    const head = document.createElement('div')
    head.className = 'task-card-head'
    const titleWrap = document.createElement('span')
    titleWrap.className = 'cron-title-wrap'
    const dot = document.createElement('span')
    dot.className = 'cron-dot' + (c.enabled ? '' : ' off')
    const title = document.createElement('span')
    title.className = 'task-title'
    title.textContent = c.summary || c.id
    titleWrap.append(dot, title)
    const st = document.createElement('span')
    st.className = 'task-status ' + (c.enabled ? 'is-on' : 'is-off')
    st.textContent = c.enabled ? '启用' : '停用'
    head.append(titleWrap, st)

    const meta = document.createElement('div')
    meta.className = 'task-meta cron-meta'
    const sched = document.createElement('span')
    sched.className = 'cron-sched'
    sched.textContent = c.scheduleText || '未设置时间'
    const idEl = document.createElement('span')
    idEl.className = 'cron-id'
    idEl.textContent = c.id
    meta.append(sched, idEl)

    const last = document.createElement('div')
    last.className = 'task-last'
    last.textContent = `最近：${cronLastText(c.last)}`

    const actions = document.createElement('div')
    actions.className = 'task-actions'
    const mk = (label, act, cls) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'task-btn' + (cls ? ' ' + cls : '')
      b.dataset.act = act
      b.dataset.id = c.id
      b.textContent = label
      actions.appendChild(b)
    }
    mk('编辑', 'cron-edit')
    mk(c.enabled ? '停用' : '启用', 'cron-toggle')
    mk('记录', 'cron-history')
    mk('删除', 'cron-delete', 'danger')

    card.append(head, meta, last, actions)
    return card
  }

  el.scheduleList.addEventListener('toggle', (e) => {
    if (e.target && e.target.classList && e.target.classList.contains('task-more')) {
      setupNotesClamp(el.scheduleList)
    }
  }, true)

  el.scheduleList.addEventListener('click', async (e) => {
    const btn = e.target.closest && e.target.closest('button[data-act]')
    if (!btn) return
    if (btn.dataset.act === 'notes-toggle') {
      const notes = btn.previousElementSibling
      if (notes) {
        const expanded = notes.classList.toggle('expanded')
        btn.textContent = expanded ? '收起' : '展开全文'
      }
      return
    }
    const id = btn.dataset.id
    const item = (state.tasks?.schedules || []).find(s => s.id === id)
    if (!item) return
    if (btn.dataset.act === 'schedule-edit') {
      openScheduleModal(item)
    } else if (btn.dataset.act === 'schedule-done') {
      try {
        await api(`/api/v1/schedules/${encodeURIComponent(id)}`, { method: 'PUT', body: { status: 'done' } })
        flash('已标记完成')
        loadTasks()
      } catch (err) { flash(`操作失败：${err.message}`) }
    } else if (btn.dataset.act === 'schedule-delete') {
      if (!confirm(`删除日程「${item.title}」？`)) return
      try {
        await api(`/api/v1/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' })
        flash('已删除')
        loadTasks()
      } catch (err) { flash(`删除失败：${err.message}`) }
    }
  })

  el.cronList.addEventListener('click', async (e) => {
    const btn = e.target.closest && e.target.closest('button[data-act]')
    if (!btn) return
    const id = btn.dataset.id
    const item = (state.tasks?.crons || []).find(c => c.id === id)
    if (!item) return
    const act = btn.dataset.act
    if (act === 'cron-edit') openCronModal(item)
    else if (act === 'cron-history') openCronArchive(item)
    else if (act === 'cron-toggle') {
      try {
        await api(`/api/v1/crons/${encodeURIComponent(id)}`, { method: 'PUT', body: { enabled: !item.enabled } })
        flash(item.enabled ? '已停用' : '已启用')
        loadTasks()
      } catch (err) { flash(`操作失败：${err.message}`) }
    } else if (act === 'cron-delete') {
      if (!confirm(`删除定时任务「${item.summary || item.id}」？`)) return
      try {
        await api(`/api/v1/crons/${encodeURIComponent(id)}`, { method: 'DELETE' })
        flash('已删除')
        loadTasks()
      } catch (err) { flash(`删除失败：${err.message}`) }
    }
  })

  // ── 日程编辑弹窗 ──
  function openScheduleModal(item) {
    state.editScheduleId = item ? item.id : ''
    el.scheduleModalTitle.textContent = item ? '编辑日程' : '新日程'
    el.scheduleTitleInput.value = item?.title || ''
    el.scheduleStartInput.value = item ? toLocalInputValue(item.startAt) : ''
    el.scheduleExpectedInput.value = item?.expectedDoneAt ? toLocalInputValue(item.expectedDoneAt) : ''
    el.scheduleRemindInput.value = item?.remindBeforeMinutes ?? 0
    el.scheduleNotesInput.value = item?.notes || ''
    el.schedulePriorityInput.value = item?.priority || 'normal'
    el.scheduleDeleteBtn.classList.toggle('hidden', !item)
    el.scheduleModal.classList.remove('hidden')
  }
  function closeScheduleModal() {
    el.scheduleModal.classList.add('hidden')
    state.editScheduleId = ''
  }

  el.addScheduleBtn.addEventListener('click', () => openScheduleModal(null))
  el.scheduleModalClose.addEventListener('click', closeScheduleModal)
  el.scheduleSaveBtn.addEventListener('click', async () => {
    const title = el.scheduleTitleInput.value.trim()
    const startAt = el.scheduleStartInput.value
    if (!title) return flash('标题不能为空')
    if (!startAt) return flash('请选择时间')
    const body = {
      title,
      startAt: startAt.replace('T', ' '),
      remindBeforeMinutes: Number(el.scheduleRemindInput.value) || 0,
      notes: el.scheduleNotesInput.value.trim(),
      priority: el.schedulePriorityInput.value,
    }
    const expectedDoneAt = el.scheduleExpectedInput.value
    if (expectedDoneAt) body.expectedDoneAt = expectedDoneAt.replace('T', ' ')
    try {
      if (state.editScheduleId) {
        await api(`/api/v1/schedules/${encodeURIComponent(state.editScheduleId)}`, { method: 'PUT', body })
      } else {
        await api('/api/v1/schedules', { method: 'POST', body })
      }
      closeScheduleModal()
      flash('已保存')
      loadTasks()
    } catch (err) { flash(`保存失败：${err.message}`) }
  })
  el.scheduleDeleteBtn.addEventListener('click', async () => {
    const id = state.editScheduleId
    if (!id) return
    if (!confirm('删除这条日程？')) return
    try {
      await api(`/api/v1/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' })
      closeScheduleModal()
      flash('已删除')
      loadTasks()
    } catch (err) { flash(`删除失败：${err.message}`) }
  })

  // ── 定时任务编辑弹窗 ──
  function cronRuleOf(schedule) {
    const s = schedule || {}
    if (s.dailyRandom === 'sleep-start') return 'randomSleep'
    if (s.dailyRandom === 'wake') return 'randomWake'
    if (s.at !== undefined) return 'once'
    if (s.idleHours !== undefined) return 'idle'
    if (s.hour === undefined) return 'hourly'
    if (s.dayOfMonth !== undefined) return 'monthly'
    if (s.dayOfWeek !== undefined) return 'weekly'
    return 'daily'
  }

  function updateCronRuleFields() {
    const rule = el.cronRuleType.value
    el.cronRuleWeekly.classList.toggle('hidden', rule !== 'weekly')
    el.cronRuleMonthly.classList.toggle('hidden', rule !== 'monthly')
    el.cronRuleHM.classList.toggle('hidden', !(rule === 'daily' || rule === 'weekly' || rule === 'monthly'))
    el.cronRuleMinuteOnly.classList.toggle('hidden', rule !== 'hourly')
    el.cronRuleOnce.classList.toggle('hidden', rule !== 'once')
    el.cronRuleIdle.classList.toggle('hidden', rule !== 'idle')
  }
  el.cronRuleType.addEventListener('change', updateCronRuleFields)

  function openCronModal(item) {
    state.editCronId = item ? item.id : ''
    el.cronModalTitle.textContent = item ? '编辑定时任务' : '新定时任务'
    el.cronIdInput.value = item?.id || ''
    el.cronIdInput.disabled = !!item
    el.cronSummaryInput.value = item?.summary || ''
    el.cronPromptInput.value = item?.prompt || ''
    el.cronEnabledInput.checked = item ? item.enabled !== false : true
    const s = item?.schedule || {}
    el.cronRuleType.value = item ? cronRuleOf(s) : 'daily'
    el.cronDowInput.value = s.dayOfWeek !== undefined ? String(s.dayOfWeek) : '1'
    el.cronDomInput.value = s.dayOfMonth !== undefined ? String(s.dayOfMonth) : '1'
    el.cronHourInput.value = s.hour !== undefined ? String(s.hour) : '9'
    el.cronMinuteInput.value = s.minute !== undefined ? String(s.minute) : '0'
    el.cronMinuteOnlyInput.value = s.minute !== undefined ? String(s.minute) : '0'
    el.cronOnceInput.value = s.at !== undefined ? toLocalInputValue(new Date(s.at)) : ''
    el.cronIdleHoursInput.value = s.idleHours !== undefined ? String(s.idleHours) : '1.5'
    el.cronRefireInput.value = s.refireHours !== undefined ? String(s.refireHours) : ''
    el.cronDeleteBtn.classList.toggle('hidden', !item)
    updateCronRuleFields()
    el.cronModal.classList.remove('hidden')
  }
  function closeCronModal() {
    el.cronModal.classList.add('hidden')
    state.editCronId = ''
  }

  el.addCronBtn.addEventListener('click', () => openCronModal(null))
  el.cronModalClose.addEventListener('click', closeCronModal)
  el.cronSaveBtn.addEventListener('click', async () => {
    const rule = el.cronRuleType.value
    const editing = state.editCronId
    const old = (state.tasks?.crons || []).find(c => c.id === editing)
    let schedule = {}
    if (rule === 'daily') {
      schedule = { hour: Number(el.cronHourInput.value), minute: Number(el.cronMinuteInput.value) }
    } else if (rule === 'weekly') {
      schedule = { dayOfWeek: Number(el.cronDowInput.value), hour: Number(el.cronHourInput.value), minute: Number(el.cronMinuteInput.value) }
    } else if (rule === 'monthly') {
      schedule = { dayOfMonth: Number(el.cronDomInput.value), hour: Number(el.cronHourInput.value), minute: Number(el.cronMinuteInput.value) }
    } else if (rule === 'hourly') {
      schedule = { minute: Number(el.cronMinuteOnlyInput.value) }
    } else if (rule === 'once') {
      if (!el.cronOnceInput.value) return flash('请选择触发时间')
      schedule = { at: el.cronOnceInput.value.replace('T', ' ') }
    } else if (rule === 'idle') {
      schedule = { idleHours: Number(el.cronIdleHoursInput.value) }
      if (el.cronRefireInput.value) schedule.refireHours = Number(el.cronRefireInput.value)
    } else if (rule === 'randomSleep') {
      schedule = { dailyRandom: 'sleep-start' }
    } else if (rule === 'randomWake') {
      schedule = { dailyRandom: 'wake' }
    }
    // 保留原有安静时段（如果有）
    if (old?.schedule?.quietHours && rule !== 'randomSleep' && rule !== 'randomWake' && rule !== 'once') {
      schedule.quietHours = old.schedule.quietHours
    }
    const body = {
      summary: el.cronSummaryInput.value.trim(),
      prompt: el.cronPromptInput.value.trim(),
      enabled: el.cronEnabledInput.checked,
      schedule,
    }
    if (!body.prompt) return flash('任务指令不能为空')
    try {
      if (editing) {
        await api(`/api/v1/crons/${encodeURIComponent(editing)}`, { method: 'PUT', body })
      } else {
        body.id = el.cronIdInput.value.trim()
        await api('/api/v1/crons', { method: 'POST', body })
      }
      closeCronModal()
      flash('已保存')
      loadTasks()
    } catch (err) { flash(`保存失败：${err.message}`) }
  })
  el.cronDeleteBtn.addEventListener('click', async () => {
    const id = state.editCronId
    if (!id) return
    if (!confirm(`删除定时任务「${id}」？`)) return
    try {
      await api(`/api/v1/crons/${encodeURIComponent(id)}`, { method: 'DELETE' })
      closeCronModal()
      flash('已删除')
      loadTasks()
    } catch (err) { flash(`删除失败：${err.message}`) }
  })

  // ── 定时任务记录 ──
  function openCronArchive(item) {
    state.archiveCronId = item.id
    el.cronArchiveTitle.textContent = `记录 · ${item.summary || item.id}`
    el.cronArchiveList.textContent = '加载中…'
    el.cronArchiveModal.classList.remove('hidden')
    api(`/api/v1/crons/${encodeURIComponent(item.id)}/archive?limit=20`).then(data => {
      el.cronArchiveList.textContent = ''
      const records = data.records || []
      if (!records.length) {
        const empty = document.createElement('div')
        empty.className = 'task-empty'
        empty.textContent = '还没有执行记录'
        el.cronArchiveList.appendChild(empty)
        return
      }
      for (const r of records) {
        const box = document.createElement('div')
        box.className = 'archive-item'
        const time = document.createElement('div')
        time.className = 'archive-time'
        time.textContent = `${formatTaskTime(r.at)}${r.isError ? ' · 失败' : ''}${r.silent ? ' · 静默' : ''}`
        const text = document.createElement('div')
        text.className = 'archive-text'
        text.textContent = r.response || (r.silent ? '（静默，无提醒）' : '（无输出）')
        box.append(time, text)
        if (r.request) {
          const det = document.createElement('details')
          det.className = 'archive-request'
          const sm = document.createElement('summary')
          sm.textContent = '任务请求'
          const pre = document.createElement('div')
          pre.className = 'archive-pre'
          pre.textContent = r.request
          det.append(sm, pre)
          box.appendChild(det)
        }
        el.cronArchiveList.appendChild(box)
      }
    }).catch(err => {
      el.cronArchiveList.textContent = `加载失败：${err.message}`
    })
  }
  el.cronArchiveClose.addEventListener('click', () => el.cronArchiveModal.classList.add('hidden'))
  el.scheduleRefreshBtn.addEventListener('click', () => loadTasks())
  el.cronRefreshBtn.addEventListener('click', () => loadTasks())

  // ── 账本 ────────────────────────────────────────────────────────────────
  let ledgerMonth = ''
  let ledgerReqToken = 0

  function ledgerMonthKey(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
  }
  function shiftLedgerMonth(mk, delta) {
    const [y, m] = mk.split('-').map(Number)
    return ledgerMonthKey(new Date(y, m - 1 + delta, 1))
  }
  function ledgerMoney(n) {
    return '¥' + (Number(n) || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  }
  function ledgerShortTime(iso) {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }
  function ledgerSourceLabels(e) {
    const labels = []
    for (const s of (e.sources || [])) {
      let label = ''
      if (s.kind === 'sms_received') label = '银行短信'
      else if (s.kind === 'payment_notification') label = s.app || '支付通知'
      else if (s.kind === 'manual') label = '手动'
      else label = s.app || s.kind || ''
      if (label && !labels.includes(label)) labels.push(label)
    }
    if (!labels.length && e.channelLabel) labels.push(e.channelLabel)
    return labels
  }

  async function loadLedger() {
    const token = ++ledgerReqToken
    try {
      const q = ledgerMonth ? `?month=${encodeURIComponent(ledgerMonth)}` : ''
      const data = await api('/api/v1/ledger' + q)
      if (token !== ledgerReqToken) return
      ledgerMonth = data.month
      renderLedger(data)
    } catch (err) {
      if (token === ledgerReqToken) el.ledgerEntries.textContent = `加载失败：${err.message}`
    }
  }

  function renderLedger(data) {
    const { month, summary, entries, budget } = data
    const [y, m] = month.split('-').map(Number)
    const nowMk = ledgerMonthKey(new Date())
    el.ledgerMonthLabel.textContent = `${y}年${m}月`
    const atLatest = month >= nowMk
    el.ledgerNextBtn.disabled = atLatest
    el.ledgerNextBtn.classList.toggle('is-disabled', atLatest)

    // 顶部统计卡
    el.ledgerCards.textContent = ''
    const daysInMonth = new Date(y, m, 0).getDate()
    const dayCount = month === nowMk ? new Date().getDate() : daysInMonth
    const avg = dayCount > 0 ? summary.expense / dayCount : 0
    const cards = [
      { label: '支出', value: ledgerMoney(summary.expense), cls: 'ledger-stat-expense' },
      { label: '收入', value: ledgerMoney(summary.income), cls: 'ledger-stat-income' },
      { label: '笔数', value: `${summary.count} 笔` },
      { label: '日均支出', value: ledgerMoney(avg) },
    ]
    for (const c of cards) {
      const card = document.createElement('div')
      card.className = 'stat-card'
      const label = document.createElement('div')
      label.className = 'stat-label'
      label.textContent = c.label
      const value = document.createElement('div')
      value.className = 'stat-value' + (c.cls ? ' ' + c.cls : '')
      value.textContent = c.value
      card.append(label, value)
      el.ledgerCards.appendChild(card)
    }

    // 预算进度
    el.ledgerBudget.textContent = ''
    if (budget && budget.monthly > 0) {
      const wrap = document.createElement('div')
      wrap.className = 'ledger-budget-card' + (budget.exceeded ? ' exceeded' : '')
      const head = document.createElement('div')
      head.className = 'ledger-budget-head'
      const left = document.createElement('span')
      left.textContent = budget.exceeded ? '本月预算 · 已超支' : '本月预算'
      const right = document.createElement('span')
      right.textContent = `${ledgerMoney(budget.spent)} / ${ledgerMoney(budget.monthly)}（${budget.percent}%）`
      head.append(left, right)
      const track = document.createElement('div')
      track.className = 'ledger-budget-track'
      const fill = document.createElement('div')
      fill.className = 'ledger-budget-fill'
      fill.style.width = `${Math.min(100, budget.percent)}%`
      track.appendChild(fill)
      const foot = document.createElement('div')
      foot.className = 'ledger-budget-foot'
      foot.textContent = budget.exceeded
        ? `超支 ${ledgerMoney(budget.spent - budget.monthly)}`
        : `还剩 ${ledgerMoney(budget.monthly - budget.spent)}`
      wrap.append(head, track, foot)
      el.ledgerBudget.appendChild(wrap)
    }

    // 分类
    el.ledgerCats.textContent = ''
    const cats = Object.entries(summary.byCategory || {}).sort((a, b) => b[1].total - a[1].total)
    if (!cats.length) {
      const empty = document.createElement('div')
      empty.className = 'task-empty'
      empty.textContent = '这个月还没有支出记录'
      el.ledgerCats.appendChild(empty)
    } else {
      const maxTotal = cats[0][1].total || 1
      for (const [name, v] of cats) {
        const row = document.createElement('div')
        row.className = 'bar-row ledger-cat-row'
        const n = document.createElement('div')
        n.className = 'bar-name'
        n.textContent = name
        const track = document.createElement('div')
        track.className = 'bar-track'
        const fill = document.createElement('div')
        fill.className = 'bar-fill'
        fill.style.width = `${Math.max(4, Math.round((v.total / maxTotal) * 100))}%`
        track.appendChild(fill)
        const val = document.createElement('div')
        val.className = 'bar-value ledger-cat-value'
        val.textContent = `${ledgerMoney(v.total)} · ${v.count}笔`
        row.append(n, track, val)
        el.ledgerCats.appendChild(row)
      }
    }

    // 明细
    el.ledgerEntries.textContent = ''
    if (!entries.length) {
      const empty = document.createElement('div')
      empty.className = 'task-empty'
      empty.textContent = '这个月没有账目'
      el.ledgerEntries.appendChild(empty)
    } else {
      for (const e of entries) {
        const row = document.createElement('div')
        row.className = 'ledger-entry'
        const main = document.createElement('div')
        main.className = 'ledger-entry-main'
        const title = document.createElement('div')
        title.className = 'ledger-entry-title'
        title.textContent = e.merchant || e.channelLabel || (e.direction === 'income' ? '收入' : '消费')
        const sub = document.createElement('div')
        sub.className = 'ledger-entry-sub'
        sub.textContent = [
          ledgerShortTime(e.time),
          [e.category, e.detail].filter(Boolean).join('/'),
          ledgerSourceLabels(e).join(' + '),
          e.note,
        ].filter(Boolean).join(' · ')
        main.append(title, sub)
        const amt = document.createElement('div')
        amt.className = 'ledger-entry-amount ' + (e.direction === 'income' ? 'income' : 'expense')
        amt.textContent = (e.direction === 'income' ? '+' : '-') + ledgerMoney(e.amount)
        row.append(main, amt)
        el.ledgerEntries.appendChild(row)
      }
    }
  }

  el.ledgerRefreshBtn.addEventListener('click', () => loadLedger())
  el.ledgerPrevBtn.addEventListener('click', () => {
    if (!ledgerMonth) return
    ledgerMonth = shiftLedgerMonth(ledgerMonth, -1)
    loadLedger()
  })
  el.ledgerNextBtn.addEventListener('click', () => {
    if (!ledgerMonth) return
    const next = shiftLedgerMonth(ledgerMonth, 1)
    if (next > ledgerMonthKey(new Date())) return
    ledgerMonth = next
    loadLedger()
  })

  // ── tabs ────────────────────────────────────────────────────────────────

  // 子页面归属哪个底部导航（应用里的「日程」「定时任务」「账本」高亮「应用」；工具从设置进入高亮「设置」）
  const NAV_PARENT = { schedule: 'apps', cron: 'apps', ledger: 'apps', tools: 'settings' }

  function showTab(name) {
    if (!el.views[name]) return
    state.tab = name
    const navName = NAV_PARENT[name] || name
    for (const key of Object.keys(el.views)) {
      el.views[key].classList.toggle('hidden', key !== name)
    }
    for (const btn of el.navButtons) {
      btn.classList.toggle('active', btn.dataset.tab === navName)
    }
    if (name === 'chat') {
      scrollToBottom()
      markReadSoon()
    }
    renderMinimizedShelf()
    if (name === 'tools') loadTools()
    if (name === 'usage') loadUsage()
    if (name === 'schedule' || name === 'cron') loadTasks()
    if (name === 'ledger') loadLedger()
    if (name === 'settings') loadSettings()
    syncChatVisible()
  }

  for (const btn of el.navButtons) {
    btn.addEventListener('click', () => showTab(btn.dataset.tab))
  }

  // 应用列表：点开子应用；子应用/工具页左上角返回
  if (el.appGrid) {
    el.appGrid.addEventListener('click', (e) => {
      const tile = e.target.closest && e.target.closest('[data-open-app]')
      if (tile) showTab(tile.dataset.openApp)
    })
  }
  if (el.scheduleBackBtn) el.scheduleBackBtn.addEventListener('click', () => showTab('apps'))
  if (el.cronBackBtn) el.cronBackBtn.addEventListener('click', () => showTab('apps'))
  if (el.ledgerBackBtn) el.ledgerBackBtn.addEventListener('click', () => showTab('apps'))
  if (el.toolsBackBtn) el.toolsBackBtn.addEventListener('click', () => showTab('settings'))
  if (el.openToolsBtn) el.openToolsBtn.addEventListener('click', () => showTab('tools'))

  // ── chat ────────────────────────────────────────────────────────────────

  function renderMessages(items) {
    el.messages.textContent = ''
    if (!items.length) {
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.textContent = personaGreeting()
      el.messages.appendChild(empty)
      requestAnimationFrame(updateChatScrollbar)
      return
    }
    for (const item of items) {
      el.messages.appendChild(buildMessageEl(item))
    }
    scrollToBottom()
  }

  function appendLinkedText(parent, text) {
    const pattern = /(https?:\/\/[^\s<>"']+)/g
    let lastIndex = 0
    let match
    while ((match = pattern.exec(text)) !== null) {
      if (match.index > lastIndex) {
        parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)))
      }
      const link = document.createElement('a')
      let cleanUrl = match[1]
      // 消息里的 Markdown 反引号/句末标点不能带进 URL，否则会 404。
      const trailing = /[`"'，。；：！？)\]}】]+$/.exec(cleanUrl)
      if (trailing) cleanUrl = cleanUrl.slice(0, -trailing[0].length)
      link.href = browserSafeUrl(cleanUrl)
      link.target = '_blank'
      link.rel = 'noopener'
      link.textContent = cleanUrl
      if (/\.apk(\?|$)/i.test(cleanUrl)) {
        link.addEventListener('click', event => {
          const bridge = notifyBridge()
          // 普通聊天里的 APK 链接先交给系统浏览器下载，不直接调用 App 内安装器；
          // 这样不会因为 Jarvis 自身的安装权限被卡住。App 更新入口仍走 installUpdate。
          if (bridge && typeof bridge.openExternal === 'function') {
            event.preventDefault()
            bridge.openExternal(browserSafeUrl(cleanUrl))
          } else if (bridge && typeof bridge.installUpdate === 'function') {
            event.preventDefault()
            bridge.installUpdate(browserSafeUrl(cleanUrl), '')
          }
        })
      }
      parent.appendChild(link)
      lastIndex = match.index + match[1].length
    }
    if (lastIndex < text.length) parent.appendChild(document.createTextNode(text.slice(lastIndex)))
  }

  // ── markdown ────────────────────────────────────────────────────────────

  function markdownSafeUrl(raw) {
    const value = String(raw || '').trim().replace(/^<|>$/g, '')
    if (!value) return ''
    if (/^(https?:\/\/|\/)/i.test(value)) return browserSafeUrl(value)
    if (/^[\w.-]+\.[a-z]{2,}([/:?#]|$)/i.test(value)) return browserSafeUrl(`https://${value}`)
    return ''
  }

  function appendMarkdownInline(parent, text) {
    const src = String(text ?? '')
    let index = 0
    let buffer = ''
    const flush = () => {
      if (!buffer) return
      parent.appendChild(document.createTextNode(buffer))
      buffer = ''
    }
    const pushEmphasis = (tag, start, marker, end) => {
      flush()
      const el = document.createElement(tag)
      appendMarkdownInline(el, src.slice(start, end))
      parent.appendChild(el)
      return end + marker.length
    }

    while (index < src.length) {
      const char = src[index]

      if (char === '`') {
        const end = src.indexOf('`', index + 1)
        if (end > index + 1) {
          flush()
          const code = document.createElement('code')
          code.textContent = src.slice(index + 1, end)
          parent.appendChild(code)
          index = end + 1
          continue
        }
      }

      if (char === '!' && src[index + 1] === '[') {
        const labelEnd = src.indexOf(']', index + 2)
        if (labelEnd > index && src[labelEnd + 1] === '(') {
          const urlEnd = src.indexOf(')', labelEnd + 2)
          if (urlEnd > labelEnd) {
            const alt = src.slice(index + 2, labelEnd)
            const url = markdownSafeUrl(src.slice(labelEnd + 2, urlEnd))
            if (url) {
              flush()
              const image = document.createElement('img')
              image.className = 'md-image'
              image.src = url
              image.alt = alt || '图片'
              image.loading = 'lazy'
              image.addEventListener('click', () => openImageViewer(url, alt || '图片'))
              parent.appendChild(image)
              index = urlEnd + 1
              continue
            }
          }
        }
      }

      if (char === '[') {
        const labelEnd = src.indexOf(']', index + 1)
        if (labelEnd > index && src[labelEnd + 1] === '(') {
          const urlEnd = src.indexOf(')', labelEnd + 2)
          if (urlEnd > labelEnd) {
            const label = src.slice(index + 1, labelEnd)
            const url = markdownSafeUrl(src.slice(labelEnd + 2, urlEnd))
            if (url) {
              flush()
              const link = document.createElement('a')
              link.href = url
              link.target = '_blank'
              link.rel = 'noopener'
              appendMarkdownInline(link, label)
              parent.appendChild(link)
              index = urlEnd + 1
              continue
            }
          }
        }
      }

      if (char === '~' && src[index + 1] === '~') {
        const end = src.indexOf('~~', index + 2)
        if (end > index + 2) {
          index = pushEmphasis('del', index + 2, '~~', end)
          continue
        }
      }

      if (char === '*' || char === '_') {
        if (char === '_'
          && /[A-Za-z0-9]/.test(src[index - 1] || '')
          && /[A-Za-z0-9]/.test(src[index + 1] || '')) {
          buffer += char
          index++
          continue
        }
        const triple = src.slice(index, index + 3)
        if (triple === '***' || triple === '___') {
          const end = src.indexOf(triple, index + 3)
          if (end > index + 3) {
            flush()
            const strong = document.createElement('strong')
            const em = document.createElement('em')
            appendMarkdownInline(em, src.slice(index + 3, end))
            strong.appendChild(em)
            parent.appendChild(strong)
            index = end + 3
            continue
          }
        }
        const double = src.slice(index, index + 2)
        if (double === '**' || double === '__') {
          const end = src.indexOf(double, index + 2)
          if (end > index + 2) {
            index = pushEmphasis('strong', index + 2, double, end)
            continue
          }
        }
        const end = src.indexOf(char, index + 1)
        if (end > index + 1) {
          index = pushEmphasis('em', index + 1, char, end)
          continue
        }
      }

      if ((char === 'h' || char === 'H') && /^https?:\/\//i.test(src.slice(index))) {
        let end = index
        while (end < src.length && !/[\s<>"']/.test(src[end])) end++
        let url = src.slice(index, end)
        const trailing = /[`"'，。；：！？)\]}>】]+$/.exec(url)
        if (trailing) url = url.slice(0, -trailing[0].length)
        flush()
        const link = document.createElement('a')
        link.href = browserSafeUrl(url)
        link.target = '_blank'
        link.rel = 'noopener'
        link.textContent = url
        parent.appendChild(link)
        index += url.length
        continue
      }

      if (char === '\n') {
        flush()
        parent.appendChild(document.createElement('br'))
        index++
        continue
      }

      buffer += char
      index++
    }
    flush()
  }

  function markdownTableStart(lines, index) {
    const line = lines[index] || ''
    const next = lines[index + 1] || ''
    return line.includes('|')
      && next.includes('|')
      && /^\s*\|?[\s:|-]*-{3,}[\s:|-]*\|?\s*$/.test(next)
  }

  function splitMarkdownTableRow(line) {
    let value = String(line || '').trim()
    if (value.startsWith('|')) value = value.slice(1)
    if (value.endsWith('|')) value = value.slice(0, -1)
    return value.split('|').map(cell => cell.trim())
  }

  function renderMarkdownTable(parent, lines, start) {
    const header = splitMarkdownTableRow(lines[start])
    const separators = splitMarkdownTableRow(lines[start + 1])
    const alignments = separators.map(cell => {
      const left = cell.startsWith(':')
      const right = cell.endsWith(':')
      return left && right ? 'center' : (right ? 'right' : 'left')
    })
    const wrap = document.createElement('div')
    wrap.className = 'md-table-wrap'
    const table = document.createElement('table')
    const thead = document.createElement('thead')
    const headRow = document.createElement('tr')
    header.forEach((cell, column) => {
      const th = document.createElement('th')
      appendMarkdownInline(th, cell)
      th.style.textAlign = alignments[column] || 'left'
      headRow.appendChild(th)
    })
    thead.appendChild(headRow)
    table.appendChild(thead)
    const tbody = document.createElement('tbody')
    let index = start + 2
    while (index < lines.length) {
      const line = lines[index]
      if (!line.trim() || !line.includes('|')) break
      const cells = splitMarkdownTableRow(line)
      const row = document.createElement('tr')
      for (let column = 0; column < header.length; column++) {
        const td = document.createElement('td')
        appendMarkdownInline(td, cells[column] || '')
        td.style.textAlign = alignments[column] || 'left'
        row.appendChild(td)
      }
      tbody.appendChild(row)
      index++
    }
    table.appendChild(tbody)
    wrap.appendChild(table)
    parent.appendChild(wrap)
    return index
  }

  function renderMarkdownList(lines, start) {
    const first = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(lines[start])
    if (!first) {
      return { el: document.createElement('ul'), next: start + 1 }
    }
    const baseIndent = first[1].length
    const ordered = /^\d+\./.test(first[2])
    const list = document.createElement(ordered ? 'ol' : 'ul')
    let index = start
    let lastItem = null

    while (index < lines.length) {
      const match = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(lines[index])
      if (!match) break
      const indent = match[1].length
      const itemOrdered = /^\d+\./.test(match[2])
      if (indent < baseIndent) break
      if (indent === baseIndent && itemOrdered !== ordered) break

      if (indent > baseIndent) {
        if (!lastItem) break
        const nested = renderMarkdownList(lines, index)
        lastItem.appendChild(nested.el)
        if (nested.next === index) break
        index = nested.next
        continue
      }

      lastItem = document.createElement('li')
      const task = /^\[([ xX])\]\s+(.*)$/.exec(match[3])
      if (task) {
        const box = document.createElement('span')
        box.className = 'md-task'
        box.textContent = task[1].toLowerCase() === 'x' ? '☑' : '☐'
        lastItem.appendChild(box)
        appendMarkdownInline(lastItem, task[2])
      } else {
        appendMarkdownInline(lastItem, match[3])
      }
      list.appendChild(lastItem)
      index++

      while (index < lines.length) {
        const nextLine = lines[index]
        if (!nextLine.trim()) { index++; break }
        if (/^(\s*)([-*+]|\d+\.)\s+/.test(nextLine)) break
        const spaces = nextLine.length - nextLine.trimStart().length
        if (spaces <= baseIndent) break
        appendMarkdownInline(lastItem, '\n' + nextLine.trim())
        index++
      }
    }
    return { el: list, next: index }
  }

  function renderMarkdownBlocks(parent, lines) {
    let index = 0
    while (index < lines.length) {
      const line = lines[index]
      if (!line.trim()) { index++; continue }

      const fence = /^\s*(```+|~~~+)\s*([A-Za-z0-9_+-]*)\s*$/.exec(line)
      if (fence) {
        const marker = fence[1][0]
        const fenceLength = fence[1].length
        const body = []
        index++
        while (index < lines.length) {
          const close = new RegExp(`^\\s*${marker}{${fenceLength},}\\s*$`)
          if (close.test(lines[index])) { index++; break }
          body.push(lines[index])
          index++
        }
        const wrap = document.createElement('div')
        wrap.className = 'md-code'
        const pre = document.createElement('pre')
        const code = document.createElement('code')
        if (fence[2]) code.className = `language-${fence[2]}`
        code.textContent = body.join('\n')
        pre.appendChild(code)
        const copy = document.createElement('button')
        copy.type = 'button'
        copy.className = 'md-copy'
        copy.textContent = '复制'
        copy.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(body.join('\n'))
            copy.textContent = '已复制'
            setTimeout(() => { copy.textContent = '复制' }, 1200)
          } catch {
            copy.textContent = '复制失败'
          }
        })
        wrap.appendChild(pre)
        wrap.appendChild(copy)
        parent.appendChild(wrap)
        continue
      }

      const heading = /^(#{1,6})\s+(.*)$/.exec(line)
      if (heading) {
        const el = document.createElement(`h${heading[1].length}`)
        appendMarkdownInline(el, heading[2])
        parent.appendChild(el)
        index++
        continue
      }

      if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
        parent.appendChild(document.createElement('hr'))
        index++
        continue
      }

      if (/^\s*>/.test(line)) {
        const quoteLines = []
        while (index < lines.length && /^\s*>/.test(lines[index])) {
          quoteLines.push(lines[index].replace(/^\s*>\s?/, ''))
          index++
        }
        const quote = document.createElement('blockquote')
        renderMarkdownBlocks(quote, quoteLines)
        parent.appendChild(quote)
        continue
      }

      if (markdownTableStart(lines, index)) {
        index = renderMarkdownTable(parent, lines, index)
        continue
      }

      if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
        const list = renderMarkdownList(lines, index)
        parent.appendChild(list.el)
        index = list.next
        continue
      }

      const paragraph = []
      while (index < lines.length) {
        const current = lines[index]
        if (!current.trim()) break
        if (paragraph.length && (
          /^\s*(```|~~~)/.test(current)
          || /^(#{1,6})\s+/.test(current)
          || /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(current)
          || /^\s*>/.test(current)
          || /^\s*([-*+]|\d+\.)\s+/.test(current)
          || markdownTableStart(lines, index)
        )) break
        paragraph.push(current)
        index++
      }
      if (!paragraph.length) { index++; continue }
      const p = document.createElement('p')
      appendMarkdownInline(p, paragraph.join('\n'))
      parent.appendChild(p)
    }
  }

  function renderMarkdown(parent, text) {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n')
    renderMarkdownBlocks(parent, lines)
  }

  function buildMessageEl(item) {
    const div = document.createElement('div')
    div.className = 'msg ' + (item.role === 'user' ? 'user' : item.role === 'system' ? 'system' : 'bot')

    // 固定时间的定时任务：在气泡里加「⏰ 定时任务 · 简要描述」小标签；空闲主动消息没有 tag
    if (item.role === 'bot' && item.tag === 'cron') {
      const tag = document.createElement('span')
      tag.className = 'msg-tag'
      tag.textContent = item.cronSummary ? `⏰ 定时任务 · ${item.cronSummary}` : '⏰ 定时任务'
      div.appendChild(tag)
    }

    if (item.text) {
      if (item.role === 'bot') {
        const md = document.createElement('div')
        md.className = 'md'
        renderMarkdown(md, item.text)
        div.appendChild(md)
      } else {
        appendLinkedText(div, item.text)
      }
    }

    if (item.attachments) {
      for (const att of item.attachments) {
        div.appendChild(buildAttachmentEl(att))
      }
    }

    if (item.file) {
      div.appendChild(buildFileEl(item.file, item.role === 'bot'))
    }

    if (item.role !== 'system') {
      const foot = document.createElement('div')
      foot.className = 'msg-foot'
      const meta = document.createElement('span')
      meta.className = 'meta'
      meta.textContent = formatTime(item.ts)
      foot.appendChild(meta)
      if (item.text) {
        const copy = document.createElement('button')
        copy.type = 'button'
        copy.className = 'msg-copy'
        copy.title = '复制这条消息'
        copy.setAttribute('aria-label', '复制这条消息')
        copy.textContent = '⧉'
        copy.addEventListener('click', event => {
          event.stopPropagation()
          copyMessageText(item.text)
        })
        foot.appendChild(copy)
      }
      div.appendChild(foot)
    }
    return div
  }

  async function copyMessageText(text) {
    const value = String(text || '')
    if (!value) return
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value)
        flash('已复制')
        return
      }
    } catch {}
    try {
      const ta = document.createElement('textarea')
      ta.value = value
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.left = '-9999px'
      ta.style.top = '0'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(ta)
      flash(ok ? '已复制' : '复制失败')
    } catch {
      flash('复制失败')
    }
  }

  function buildAttachmentEl(att) {
    const url = att.url
      ? absUrl(att.url)
      : (att.mediaId
        ? `${state.url}/api/v1/media/${encodeURIComponent(att.mediaId)}?token=${encodeURIComponent(state.token)}&device=${encodeURIComponent(state.device)}`
        : '')
    const kind = att.kind || (String(att.mime || '').startsWith('image/') ? 'image' : 'file')
    return buildMediaEl({ name: att.fileName || att.name, url, kind, size: att.size })
  }

  function buildFileEl(file, allowFeedback = false) {
    const url = file.url
      ? absUrl(file.url)
      : (file.id ? `${state.url}/api/file/${encodeURIComponent(file.id)}?token=${encodeURIComponent(state.token)}` : '')
    return buildMediaEl({
      id: file.id,
      name: file.name,
      url,
      kind: file.kind || (file.isImage ? 'image' : 'file'),
      size: file.size,
      allowFeedback,
    })
  }

  function buildImageFeedback(fileId, name) {
    const bar = document.createElement('div')
    bar.className = 'image-feedback'
    const makeButton = (rating, icon, label) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'image-feedback-btn'
      button.dataset.rating = rating
      button.textContent = icon
      button.title = label
      button.setAttribute('aria-label', label)
      button.addEventListener('click', event => {
        event.stopPropagation()
        openImageFeedback(fileId, name, rating, bar)
      })
      return button
    }
    bar.appendChild(makeButton('like', '👍', '这张画得很好，记下来'))
    bar.appendChild(makeButton('dislike', '👎', '不喜欢这张，下次避开'))
    return bar
  }

  function openImageFeedback(fileId, name, rating, bar) {
    if (!el.imageFeedbackSheet) return
    pendingImageFeedback = { fileId: fileId || '', name: name || '', rating, bar }
    el.imageFeedbackTitle.textContent = rating === 'like' ? '这张哪里好？' : '这张哪里不喜欢？'
    el.imageFeedbackNote.value = ''
    el.imageFeedbackTags.textContent = ''
    for (const label of IMAGE_FEEDBACK_TAGS) {
      const chip = document.createElement('button')
      chip.type = 'button'
      chip.className = 'feedback-tag'
      chip.dataset.tag = label
      chip.textContent = label
      chip.addEventListener('click', () => chip.classList.toggle('active'))
      el.imageFeedbackTags.appendChild(chip)
    }
    el.imageFeedbackSheet.classList.remove('hidden')
  }

  function closeImageFeedback() {
    if (el.imageFeedbackSheet) el.imageFeedbackSheet.classList.add('hidden')
    pendingImageFeedback = null
  }

  async function submitImageFeedback(withReason = true) {
    const pending = pendingImageFeedback
    if (!pending) return
    const tags = withReason
      ? [...(el.imageFeedbackTags?.querySelectorAll('.feedback-tag.active') || [])].map(chip => chip.dataset.tag)
      : []
    const note = withReason ? String(el.imageFeedbackNote?.value || '').trim().slice(0, 200) : ''
    try {
      await api('/api/v1/image-feedback', {
        method: 'POST',
        body: {
          fileId: pending.fileId,
          name: pending.name,
          rating: pending.rating,
          tags,
          note,
        },
      })
      for (const btn of pending.bar.querySelectorAll('.image-feedback-btn')) {
        btn.classList.toggle('active', btn.dataset.rating === pending.rating)
      }
      flash(pending.rating === 'like' ? '已记下喜欢的点喵' : '已记下不喜欢的点喵')
    } catch {
      flash('反馈没保存上喵')
    }
    closeImageFeedback()
  }

  function bindNativeFileLink(link, name, url, id, kind, size) {
    const isApk = /\.apk(\?|$)/i.test(name || '') || /\.apk(\?|$)/i.test(url || '')
    const ext = fileExt(name)
    link.addEventListener('click', event => {
      // APK 没有预览意义，仍旧交给系统浏览器/安装器
      if (isApk) {
        const bridge = notifyBridge()
        if (bridge && typeof bridge.openExternal === 'function') {
          event.preventDefault()
          bridge.openExternal(browserSafeUrl(url))
          return
        }
        if (bridge && typeof bridge.installUpdate === 'function') {
          event.preventDefault()
          bridge.installUpdate(browserSafeUrl(url), '')
        }
        return
      }
      // 压缩包先下载，App 内只保留最小化入口没有意义
      if (['zip', 'rar', '7z'].includes(ext)) {
        const bridge = notifyBridge()
        if (bridge && typeof bridge.openExternal === 'function') {
          event.preventDefault()
          bridge.openExternal(browserSafeUrl(url))
        }
        return
      }
      // 其余文件在 App 内打开，退出时可选择最小化到右侧
      event.preventDefault()
      openFileViewer({ id: id || '', name: name || '文件', url, kind: kind || 'file', size: size || 0 })
    })
  }

  function fileVisual(name) {
    const ext = String(name || '').split('.').pop().toLowerCase()
    const map = {
      apk: { label: 'APK', cls: 'apk', type: '安装包' },
      pdf: { label: 'PDF', cls: 'pdf', type: 'PDF 文档' },
      doc: { label: 'DOC', cls: 'doc', type: 'Word 文档' },
      docx: { label: 'DOC', cls: 'doc', type: 'Word 文档' },
      xls: { label: 'XLS', cls: 'sheet', type: '表格' },
      xlsx: { label: 'XLS', cls: 'sheet', type: '表格' },
      csv: { label: 'CSV', cls: 'sheet', type: '表格' },
      ppt: { label: 'PPT', cls: 'ppt', type: '演示文稿' },
      pptx: { label: 'PPT', cls: 'ppt', type: '演示文稿' },
      zip: { label: 'ZIP', cls: 'zip', type: '压缩包' },
      rar: { label: 'RAR', cls: 'zip', type: '压缩包' },
      '7z': { label: '7Z', cls: 'zip', type: '压缩包' },
      txt: { label: 'TXT', cls: 'text', type: '文本' },
      md: { label: 'MD', cls: 'text', type: 'Markdown' },
      json: { label: 'JSON', cls: 'text', type: '数据文件' },
    }
    return map[ext] || { label: (ext || 'FILE').slice(0, 4).toUpperCase(), cls: 'generic', type: '文件' }
  }

  function formatVoiceDuration(sec) {
    const n = Math.max(1, Math.round(Number(sec) || 0))
    if (n < 60) return `${n}″`
    return `${Math.floor(n / 60)}′${String(n % 60).padStart(2, '0')}″`
  }

  let activeVoice = null

  function toggleVoicePlayback(row, audio) {
    if (!audio || !audio.getAttribute('src')) return
    if (!audio.paused) { audio.pause(); return }
    if (activeVoice && activeVoice.audio !== audio) {
      try { activeVoice.audio.pause() } catch {}
      if (activeVoice.row) activeVoice.row.classList.remove('playing')
    }
    activeVoice = { audio, row }
    const played = audio.play()
    if (played && typeof played.catch === 'function') {
      played.catch(() => { row.classList.remove('playing'); flash('语音播放失败') })
    }
  }

  // 微信风格语音条：声波图标 + 时长，点按播放，不用原生 audio 控件
  function buildVoiceRow(url) {
    const row = document.createElement('div')
    row.className = 'voice-row'
    row.setAttribute('role', 'button')
    row.tabIndex = 0
    row.setAttribute('aria-label', '播放语音')

    const icon = document.createElement('span')
    icon.className = 'voice-icon'
    icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><path class="vw w1" d="M8.8 8.8a4.6 4.6 0 0 1 0 6.4"/><path class="vw w2" d="M12.2 6a8.6 8.6 0 0 1 0 12"/><path class="vw w3" d="M15.6 3.4a12.4 12.4 0 0 1 0 17.2"/></svg>'
    const dur = document.createElement('span')
    dur.className = 'voice-dur'
    dur.textContent = '语音'
    row.append(icon, dur)

    const audio = document.createElement('audio')
    audio.preload = 'metadata'
    audio.className = 'voice-audio'
    if (url) audio.src = url
    const applyDuration = () => {
      const d = Number(audio.duration)
      if (Number.isFinite(d) && d > 0) {
        dur.textContent = formatVoiceDuration(d)
        row.style.minWidth = `${Math.min(160, 66 + Math.round(d) * 4)}px`
      }
    }
    audio.addEventListener('loadedmetadata', applyDuration)
    audio.addEventListener('durationchange', applyDuration)
    if (audio.readyState >= 1) applyDuration()
    audio.addEventListener('play', () => row.classList.add('playing'))
    audio.addEventListener('pause', () => row.classList.remove('playing'))
    audio.addEventListener('ended', () => row.classList.remove('playing'))

    const handleToggle = event => {
      event.preventDefault()
      event.stopPropagation()
      toggleVoicePlayback(row, audio)
    }
    row.addEventListener('click', handleToggle)
    row.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') handleToggle(event)
    })
    return { row, audio }
  }

  function buildMediaEl({ id, name, url, kind, size, allowFeedback }) {
    const wrap = document.createElement('div')
    if (kind === 'image') {
      const img = document.createElement('img')
      img.className = 'media'
      img.src = url
      img.alt = name || '图片'
      img.addEventListener('click', () => openImageViewer(url, name || '图片'))
      wrap.appendChild(img)
      if (allowFeedback) wrap.appendChild(buildImageFeedback(id, name))
      return wrap
    }
    if (kind === 'video') {
      const video = document.createElement('video')
      video.className = 'media'
      video.src = url
      video.controls = true
      wrap.appendChild(video)
      return wrap
    }
    if (kind === 'audio') {
      const voice = buildVoiceRow(url)
      wrap.appendChild(voice.row)
      wrap.appendChild(voice.audio)
      return wrap
    }
    const isApk = /\.apk(\?|$)/i.test(name || '') || /\.apk(\?|$)/i.test(url || '')
    const visual = fileVisual(name)
    const card = document.createElement('a')
    card.className = 'file-card ' + (isApk ? 'is-apk' : '')
    card.href = browserSafeUrl(url)
    card.target = '_blank'
    card.rel = 'noopener'

    const icon = document.createElement('span')
    icon.className = 'file-icon ' + visual.cls
    icon.textContent = visual.label
    card.appendChild(icon)

    const info = document.createElement('span')
    info.className = 'file-info'
    const nameEl = document.createElement('span')
    nameEl.className = 'file-name'
    nameEl.textContent = name || '文件'
    info.appendChild(nameEl)
    const meta = document.createElement('span')
    meta.className = 'file-meta'
    meta.textContent = [visual.type, size ? formatSize(size) : ''].filter(Boolean).join(' · ')
    info.appendChild(meta)
    card.appendChild(info)

    const action = document.createElement('span')
    action.className = 'file-action'
    action.textContent = isApk ? '下载' : '打开'
    card.appendChild(action)

    bindNativeFileLink(card, name || '', url, id || '', kind || 'file', size)
    wrap.appendChild(card)
    return wrap
  }

  function formatSize(bytes) {
    const n = Number(bytes) || 0
    if (n < 1024) return `${n} B`
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
    return `${(n / 1024 / 1024).toFixed(1)} MB`
  }

  function appendMessage(item) {
    const wasAtBottom = el.messages.scrollTop + el.messages.clientHeight >= el.messages.scrollHeight - 60
    state.messages.push(item)
    if (el.messages.querySelector('.empty-state')) el.messages.textContent = ''
    el.messages.appendChild(buildMessageEl(item))
    if (wasAtBottom) scrollToBottom()
    else requestAnimationFrame(updateChatScrollbar)
    scheduleSessionCacheSave()
  }

  function updateChatScrollbar() {
    const messages = el.messages
    const track = el.chatScrollbar
    const thumb = el.chatScrollbarThumb
    if (!messages || !track || !thumb) return
    const maxScroll = Math.max(0, messages.scrollHeight - messages.clientHeight)
    if (maxScroll < 2) {
      track.classList.add('hidden')
      if (el.scrollBottomBtn) el.scrollBottomBtn.classList.add('hidden')
      return
    }
    track.classList.remove('hidden')
    const trackHeight = track.clientHeight
    const thumbHeight = Math.max(32, Math.round(trackHeight * messages.clientHeight / messages.scrollHeight))
    const maxTop = Math.max(0, trackHeight - thumbHeight)
    const ratio = maxScroll ? Math.min(1, Math.max(0, messages.scrollTop / maxScroll)) : 0
    thumb.style.height = thumbHeight + 'px'
    thumb.style.transform = `translateY(${Math.round(maxTop * ratio)}px)`
    if (el.scrollBottomBtn) {
      el.scrollBottomBtn.classList.toggle('hidden', messages.scrollTop >= maxScroll - 40)
    }
  }

  function scrollToBottom() {
    requestAnimationFrame(() => {
      el.messages.scrollTop = el.messages.scrollHeight
      updateChatScrollbar()
    })
  }

  const TOOL_TIPS = new Map([
    ['Bash', '执行命令中'],
    ['Read', '读取文件中'],
    ['Write', '写入文件中'],
    ['Edit', '修改文件中'],
    ['MultiEdit', '修改文件中'],
    ['NotebookEdit', '修改笔记中'],
    ['Glob', '查找文件中'],
    ['Grep', '搜索内容中'],
    ['WebSearch', '搜索资料中'],
    ['WebFetch', '读取网页中'],
    ['Task', '处理子任务中'],
    ['Agent', '处理子任务中'],
    ['TodoWrite', '整理任务中'],
    ['cn_calendar', '查询日历中'],
    ['weather_query', '查询天气中'],
    ['festival_query', '查询节日中'],
    ['my_location', '定位中'],
    ['file_builder', '生成文件中'],
    ['read_word', '读取 Word 文档中'],
    ['unzip_file', '解压文件中'],
    ['screenshot', '截屏中'],
    ['image_gen', '生成图片中'],
    ['abstract_image', '生成表情图中'],
    ['mouse_control', '操作鼠标中'],
    ['keyboard_control', '操作键盘中'],
    ['input_session', '控制键鼠中'],
    ['restart', '重启服务中'],
    ['persona', '处理人设中'],
  ])

  // MCP 名称格式：mcp__<服务>__<工具>...；按服务+动作给出自然描述。
  const TOOL_SERVICE_ACTIONS = new Map([
    ['cron', { default: '处理定时任务中', add: '创建定时任务中', list: '查看定时任务中', update: '修改定时任务中', delete: '删除定时任务中' }],
    ['schedule', { default: '处理日程中', add: '添加日程中', list: '查看日程中', update: '修改日程中', delete: '删除日程中' }],
    ['notes', { default: '整理笔记中', add: '记录笔记中', read: '查看笔记中', task_done: '更新任务中' }],
    ['persona', { default: '处理人设中', get_persona: '查看人设中', update_persona: '修改人设中' }],
    ['restart', { default: '重启服务中' }],
    ['_meta', { default: '管理工具中', create_tool: '创建工具中', update_tool: '修改工具中', delete_tool: '删除工具中', list_tools: '查看工具中', toggle_tool: '开关工具中', get_tool_template: '查看工具模板中' }],
    ['android_native', { default: '操作手机中', android_notification: '发送通知中', android_alarm: '设置闹钟中', android_location: '获取定位中', android_calendar: '处理日历中' }],
  ])

  function toolTip(name) {
    const raw = String(name || '').trim()
    if (!raw) return '执行操作中'
    const direct = TOOL_TIPS.get(raw) || TOOL_TIPS.get(raw.replace(/^mcp__/, ''))
    if (direct) return direct

    const parts = raw.replace(/^mcp__/, '').split('__').filter(Boolean)
    const service = parts[0] || ''
    const action = parts[1] || ''
    if (TOOL_TIPS.has(service)) return TOOL_TIPS.get(service)
    const actions = TOOL_SERVICE_ACTIONS.get(service)
    if (actions) return actions[action] || actions.default
    // 不认识的自定义工具：给通用描述，绝不展示代码方法名。
    return '执行操作中'
  }

  // 状态文案按当前用户自己的 AI 人设语气显示，不再固定为猫娘。
  function runStatusTone() {
    const meta = state.persona || {}
    // 人设还没加载好时保持旧版观感，加载后再按用户自己的设置切换。
    if (!meta.loaded) return 'cat'
    if (meta.statusStyle === 'cat' || meta.statusStyle === 'plain' || meta.statusStyle === 'custom') {
      return meta.statusStyle
    }
    // auto：人设里写了猫娘/喵等特征才使用猫娘语气。
    return /喵|猫娘|nya|ฅ/i.test(meta.content || '') ? 'cat' : 'plain'
  }

  function statusBaseLabel(status) {
    switch (status?.state) {
      case 'queued': return '排队中'
      case 'tool': return toolTip(status.tool)
      case 'writing': return '整理回复中'
      case 'started':
      case 'thinking':
      default: return '思考中'
    }
  }

  function decorateStatus(base) {
    const tone = runStatusTone()
    if (tone === 'cat') return `${base}喵…`
    if (tone === 'custom') {
      const suffix = String(state.persona?.statusSuffix || '').trim()
      return suffix ? `${base}${suffix}…` : `${base}…`
    }
    return `${base}…`
  }

  function runStatusLabel(status) {
    if (status?.state === 'interim') {
      // interim 是服务端按人设生成的整句，直接展示。
      return String(status.text || '').trim() || decorateStatus('处理中')
    }
    return decorateStatus(statusBaseLabel(status))
  }

  /** 输入框/空会话文案也跟着人设走，非猫娘用户不再被塞一句“喵～”。 */
  function personaGreeting() {
    return `和 Jarvis 说点什么${runStatusTone() === 'cat' ? '喵～' : '～'}`
  }

  function applyPersonaChrome() {
    const greeting = personaGreeting()
    if (el.input) el.input.placeholder = greeting
    const empty = el.messages?.querySelector('.empty-state')
    if (empty) empty.textContent = greeting
  }

  // 子代理运行中标志（与安卓端一致：同一个标志，显示运行中数量）
  function renderSubagentStatus() {
    if (!el.subagentStatus) return
    const n = (state.subagentActive && state.subagentActive.size) || 0
    if (n <= 0) {
      el.subagentStatus.classList.add('hidden')
      return
    }
    if (el.subagentStatusText) el.subagentStatusText.textContent = `子代理运行中 ×${n}（后台异步，可继续对话）`
    el.subagentStatus.classList.remove('hidden')
  }

  // 运行状态独立于消息时间线：刷新/重连/插入消息都不会把它冲掉。
  function setRunStatus(status) {
    if (!el.runStatus) return
    if (!status || status.state === 'done') { clearRunStatus(); return }
    const label = runStatusLabel(status)
    state.runStatus.since = Number(status.since) || state.runStatus.since || Date.now()
    state.runStatus.text = label
    state.runStatus.raw = status
    el.runStatusText.textContent = label
    el.runStatus.classList.remove('hidden')
    renderRunElapsed()
    if (!state.runStatus.timer) {
      state.runStatus.timer = setInterval(renderRunElapsed, 1000)
    }
    // 兜底：断线丢失 done 事件时，45 分钟后自动收起。
    clearTimeout(state.runStatus.staleTimer)
    state.runStatus.staleTimer = setTimeout(clearRunStatus, 45 * 60 * 1000)
  }

  function renderRunElapsed() {
    if (!el.runStatusElapsed) return
    const seconds = Math.max(0, Math.floor((Date.now() - (state.runStatus.since || Date.now())) / 1000))
    el.runStatusElapsed.textContent = seconds >= 1 ? `${seconds}s` : ''
  }

  function clearRunStatus() {
    if (state.runStatus.timer) {
      clearInterval(state.runStatus.timer)
      state.runStatus.timer = null
    }
    clearTimeout(state.runStatus.staleTimer)
    state.runStatus.staleTimer = null
    state.runStatus.since = 0
    state.runStatus.text = ''
    state.runStatus.raw = null
    if (el.runStatus) el.runStatus.classList.add('hidden')
    if (el.runStatusElapsed) el.runStatusElapsed.textContent = ''
  }

  /** 人设保存后立即刷新状态条语气，不必等下一次状态事件。 */
  function refreshRunStatusTone() {
    const raw = state.runStatus.raw
    if (!raw || !el.runStatus || el.runStatus.classList.contains('hidden')) return
    const label = runStatusLabel(raw)
    state.runStatus.text = label
    el.runStatusText.textContent = label
  }

  function showTyping() {
    setRunStatus({ state: 'thinking', since: Date.now() })
  }

  function clearTyping() {
    clearRunStatus()
  }

  async function refreshContext() {
    if (!state.token) return
    try {
      const data = await api('/api/v1/context')
      renderContext(data.context || null)
    } catch {}
  }

  async function loadSession() {
    if (!state.token) return
    try {
      const data = await api('/api/v1/session/current')
      state.sessionId = data.session?.sessionId || data.sessionId || ''
      state.syncCursor = Number(data.cursor || 0)
      state.messages = Array.isArray(data.messages) ? data.messages : []
      state.context = data.context || null
      renderContext(state.context)
      state.oldestSeq = Number(data.oldestSeq ?? (state.messages[0]?.seq || 0))
      state.hasMore = !!data.hasMore
      const localFiles = readLocalFiles().filter(item => item.sessionId === state.sessionId)
      const fileKey = item => item?.id ? `id:${item.id}` : `url:${item?.url || ''}`
      const knownFiles = new Set(state.messages.filter(m => m.file).map(m => fileKey(m.file)))
      for (const item of localFiles) {
        const key = fileKey(item)
        if (knownFiles.has(key)) continue
        knownFiles.add(key)
        state.messages.push({
          role: 'bot',
          file: { id: item.id, name: item.name, url: item.url, kind: item.kind, isImage: item.isImage, size: item.size },
          ts: item.ts,
          local: true,
        })
      }
      // 文件消息按发送时间插回原位置，不能统一堆在最后。
      state.messages.sort((a, b) => {
        const at = Date.parse(a.ts || '') || 0
        const bt = Date.parse(b.ts || '') || 0
        if (at !== bt) return at - bt
        const as = Number.isInteger(a.seq) ? a.seq : Number.MAX_SAFE_INTEGER
        const bs = Number.isInteger(b.seq) ? b.seq : Number.MAX_SAFE_INTEGER
        return as - bs
      })
      renderMessages(state.messages)
      setOwnerChip(!!data.owner)
      setUnread(data.unread || 0)
      // 刷新/重连后恢复服务端的真实运行状态，而不是把状态当成消息重建。
      if (data.running) setRunStatus(data.running)
      else clearRunStatus()
      markReadSoon()
      loadMood().catch(() => {})
      saveSessionCache()
    } catch (err) {
      try {
        const data = await api('/api/history')
        state.messages = Array.isArray(data.messages) ? data.messages : []
        renderMessages(state.messages)
      } catch {
        // 网络差时保留本地缓存视图，不要清空成白屏
        if (!state.messages.length) renderMessages([])
        appendMessage({ role: 'system', text: `会话加载失败：${err.message}`, ts: new Date().toISOString() })
      }
    }
  }

  async function loadOlder() {
    if (!state.token || !state.hasMore || state.loadingOlder) return
    state.loadingOlder = true
    showOlderLoading()
    let keepHint = false
    const container = el.messages
    const previousHeight = container.scrollHeight
    const previousTop = container.scrollTop
    try {
      const data = await api(`/api/v1/session/history?before=${encodeURIComponent(state.oldestSeq || 0)}&limit=120`)
      if (data.sessionId && state.sessionId && data.sessionId !== state.sessionId) {
        await loadSession()
        return
      }
      const older = Array.isArray(data.messages) ? data.messages : []
      if (!older.length) {
        state.hasMore = false
        showOlderLoading('已经到最上面了')
        keepHint = true
        return
      }
      const known = new Set(state.messages.map(m => m.id).filter(Boolean))
      const prepend = older.filter(m => !known.has(m.id))
      state.messages = [...prepend, ...state.messages]
      state.oldestSeq = Number(data.oldestSeq ?? state.oldestSeq)
      state.hasMore = !!data.hasMore
      // 只增量插入旧消息，避免每次翻页重建整个消息列表
      if (prepend.length) {
        if (el.messages.querySelector('.empty-state')) el.messages.textContent = ''
        const fragment = document.createDocumentFragment()
        for (const item of prepend) fragment.appendChild(buildMessageEl(item))
        el.messages.insertBefore(fragment, el.messages.firstChild)
      }
      requestAnimationFrame(() => {
        container.scrollTop = previousTop + (container.scrollHeight - previousHeight)
        updateChatScrollbar()
      })
    } catch {}
    finally {
      state.loadingOlder = false
      hideOlderLoading(keepHint ? 700 : 220)
    }
  }

  async function loadMe() {
    if (!state.token) return
    try {
      const data = await api('/api/v1/me')
      state.me = data
      setOwnerChip(!!data.owner)
      renderConnection()
      if (el.testChip) el.testChip.textContent = data.testMode ? '测试' : 'App'
    } catch {}
  }

  // ── AI 人设 ─────────────────────────────────────────────────────────────

  async function loadPersona() {
    if (!state.token) return false
    try {
      const data = await api('/api/v1/persona')
      state.persona = {
        loaded: true,
        content: String(data.persona || ''),
        statusStyle: data.status?.style || 'auto',
        statusSuffix: data.status?.suffix || '',
        presets: Array.isArray(data.presets) ? data.presets : [],
      }
      renderPersonaSummary()
      renderPersonaPresets()
      applyPersonaChrome()
      refreshRunStatusTone()
      return true
    } catch {
      return false
    }
  }

  const PERSONA_STATUS_LABELS = {
    auto: '跟随人设',
    cat: '猫娘可爱',
    plain: '简洁中性',
    custom: '自定义后缀',
  }

  function renderPersonaSummary() {
    if (!el.personaSummary) return
    const meta = state.persona || {}
    if (!meta.loaded) {
      el.personaSummary.textContent = state.token ? '加载中…' : '未登录'
      if (el.personaPreview) {
        el.personaPreview.textContent = state.token ? '加载中…' : '登录后可设置你专属的 AI 人设。'
      }
      return
    }
    const tone = PERSONA_STATUS_LABELS[meta.statusStyle] || '跟随人设'
    const suffix = meta.statusStyle === 'custom' && meta.statusSuffix ? `「${meta.statusSuffix}」` : ''
    el.personaSummary.textContent = `运行状态：${tone}${suffix}`
    if (el.personaPreview) {
      el.personaPreview.textContent = String(meta.content || '').trim() || '还没有设置人设'
    }
  }

  function renderPersonaPresets() {
    const presets = Array.isArray(state.persona?.presets) ? state.persona.presets : []

    if (el.personaPresets) {
      el.personaPresets.textContent = ''
      for (const preset of presets) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'persona-preset'
        btn.textContent = preset.label || preset.id || '预设'
        btn.title = preset.summary || ''
        btn.addEventListener('click', () => {
          el.personaContent.value = preset.content || ''
          el.personaContent.focus()
        })
        el.personaPresets.appendChild(btn)
      }
      if (el.personaPresetsWrap) el.personaPresetsWrap.classList.toggle('hidden', !presets.length)
    }

    // 设置页也把预定义人设放在人设摘要后面，点一下带着内容打开编辑器。
    if (el.personaPresetsSettings) {
      el.personaPresetsSettings.textContent = ''
      for (const preset of presets) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'persona-preset'
        btn.textContent = preset.label || preset.id || '预设'
        btn.title = preset.summary || ''
        btn.addEventListener('click', () => {
          openPersonaModalWithPreset(preset).catch(() => {})
        })
        el.personaPresetsSettings.appendChild(btn)
      }
      if (el.personaPresetsSettingsWrap) {
        el.personaPresetsSettingsWrap.classList.toggle('hidden', !presets.length)
      }
    }
  }

  async function openPersonaModalWithPreset(preset) {
    const ok = await openPersonaModal()
    if (!ok) return
    el.personaContent.value = preset?.content || ''
    el.personaStatusStyle.value = 'auto'
    togglePersonaSuffixRow()
    el.personaContent.focus()
  }

  function togglePersonaSuffixRow() {
    if (!el.personaSuffixRow || !el.personaStatusStyle) return
    el.personaSuffixRow.classList.toggle('hidden', el.personaStatusStyle.value !== 'custom')
  }

  async function openPersonaModal() {
    if (!state.token) { showLogin(''); return false }
    // 打开时重新拉取，避免聊天里刚改过人设却被旧文案覆盖。
    const ok = await loadPersona()
    if (!ok) {
      toast('人设加载失败，请检查连接后重试')
      return false
    }
    el.personaContent.value = state.persona?.content || ''
    el.personaStatusStyle.value = state.persona?.statusStyle || 'auto'
    el.personaStatusSuffix.value = state.persona?.statusSuffix || ''
    togglePersonaSuffixRow()
    renderPersonaPresets()
    el.personaModal.classList.remove('hidden')
    setTimeout(() => el.personaContent.focus(), 60)
    return true
  }

  function closePersonaModal() {
    if (el.personaModal) el.personaModal.classList.add('hidden')
  }

  async function savePersona() {
    const content = String(el.personaContent.value || '').trim()
    if (!content) { toast('人设内容不能为空'); return }
    const statusStyle = el.personaStatusStyle.value || 'auto'
    const statusSuffix = String(el.personaStatusSuffix.value || '').trim().slice(0, 16)
    el.personaSave.disabled = true
    try {
      const data = await api('/api/v1/persona', {
        method: 'PUT',
        body: { persona: content, statusStyle, statusSuffix },
      })
      state.persona = {
        ...(state.persona || {}),
        loaded: true,
        content: String(data.persona || content),
        statusStyle: data.status?.style || statusStyle,
        statusSuffix: data.status?.suffix || statusSuffix,
      }
      renderPersonaSummary()
      applyPersonaChrome()
      refreshRunStatusTone()
      closePersonaModal()
      toast('AI 人设已保存，下一轮对话生效')
    } catch (err) {
      toast(`保存失败：${err.message}`)
    } finally {
      el.personaSave.disabled = false
    }
  }

  if (el.personaEntry) {
    el.personaEntry.addEventListener('click', () => { openPersonaModal().catch(() => {}) })
  }
  if (el.editPersona) {
    el.editPersona.addEventListener('click', () => { openPersonaModal().catch(() => {}) })
  }
  if (el.personaCancel) el.personaCancel.addEventListener('click', closePersonaModal)
  if (el.personaStatusStyle) el.personaStatusStyle.addEventListener('change', togglePersonaSuffixRow)
  if (el.personaSave) {
    el.personaSave.addEventListener('click', () => { savePersona().catch(() => {}) })
  }
  if (el.personaReset) {
    el.personaReset.addEventListener('click', () => {
      const preset = (state.persona?.presets || [])[0]
      if (!preset) return
      el.personaContent.value = preset.content || ''
      el.personaStatusStyle.value = 'auto'
      togglePersonaSuffixRow()
      el.personaContent.focus()
    })
  }
  if (el.personaMoreSettings) {
    el.personaMoreSettings.addEventListener('click', () => {
      closePersonaModal()
      showTab('settings')
      const section = $('settingsPersona')
      if (section) setTimeout(() => section.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80)
    })
  }

  // attachments
  el.attach.addEventListener('click', toggleAttachSheet)
  el.attachBackdrop.addEventListener('click', closeAttachSheet)
  el.attachCancel.addEventListener('click', closeAttachSheet)
  for (const item of el.attachItems) {
    item.addEventListener('click', () => pickAttachment(item.dataset.kind))
  }

  if (el.fileViewerClose) el.fileViewerClose.addEventListener('click', quitViewerFile)
  if (el.fileViewer) {
    el.fileViewer.addEventListener('click', event => {
      if (event.target === el.fileViewer) quitViewerFile()
    })
  }
  if (el.fileViewerDownload) el.fileViewerDownload.addEventListener('click', downloadViewerFile)
  if (el.fileViewerSystem) el.fileViewerSystem.addEventListener('click', openViewerSystem)
  if (el.fileViewerMinimize) el.fileViewerMinimize.addEventListener('click', minimizeViewerFile)
  if (el.imageFeedbackSave) el.imageFeedbackSave.addEventListener('click', () => submitImageFeedback(true))
  if (el.imageFeedbackSkip) el.imageFeedbackSkip.addEventListener('click', () => submitImageFeedback(false))
  if (el.imageFeedbackBackdrop) el.imageFeedbackBackdrop.addEventListener('click', closeImageFeedback)
  if (el.minimizedToggle) {
    el.minimizedToggle.addEventListener('click', () => {
      minimizedShelfCollapsed = !minimizedShelfCollapsed
      renderMinimizedShelf()
    })
  }
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && el.fileViewer && !el.fileViewer.classList.contains('hidden')) {
      quitViewerFile()
    }
  })

  function toggleAttachSheet() {
    const willOpen = el.attachSheet.classList.contains('hidden')
    el.attachSheet.classList.toggle('hidden', !willOpen)
    el.attach.setAttribute('aria-expanded', willOpen ? 'true' : 'false')
  }
  function closeAttachSheet() {
    el.attachSheet.classList.add('hidden')
    el.attach.setAttribute('aria-expanded', 'false')
  }
  function pickAttachment(kind) {
    const configs = {
      image: { accept: 'image/*', multiple: true },
      camera: { accept: 'image/*', multiple: false, capture: 'environment' },
      video: { accept: 'video/*', multiple: true },
      cameraVideo: { accept: 'video/*', multiple: false, capture: 'environment' },
      audio: { accept: 'audio/*', multiple: false },
      file: { accept: '', multiple: true },
    }
    const config = configs[kind] || configs.file
    if (config.accept) el.fileInput.setAttribute('accept', config.accept)
    else el.fileInput.removeAttribute('accept')
    if (config.multiple) el.fileInput.setAttribute('multiple', '')
    else el.fileInput.removeAttribute('multiple')
    if (config.capture) el.fileInput.setAttribute('capture', config.capture)
    else el.fileInput.removeAttribute('capture')
    closeAttachSheet()
    el.fileInput.click()
  }

  // 开始上传一个附件；失败时保留卡片（可随下次发送自动重试），不再静默移除
  function startAttachmentUpload(placeholder) {
    placeholder.uploading = true
    placeholder.failed = false
    placeholder.error = ''
    renderAttachments()
    placeholder.uploadPromise = uploadFile(placeholder.file)
      .then(uploaded => {
        uploaded.previewUrl = placeholder.previewUrl
        uploaded.uploading = false
        const index = state.attachments.indexOf(placeholder)
        if (index >= 0) state.attachments[index] = uploaded
        renderAttachments()
        return uploaded
      })
      .catch(err => {
        placeholder.uploading = false
        placeholder.failed = true
        placeholder.error = err.message
        renderAttachments()
        toast(`「${placeholder.fileName}」上传失败：${err.message}`)
        return null
      })
    return placeholder.uploadPromise
  }

  el.fileInput.addEventListener('change', async () => {
    const files = Array.from(el.fileInput.files || [])
    el.fileInput.value = ''
    const pending = []
    for (const file of files) {
      if (state.attachments.length >= MAX_ATTACHMENTS) { toast(`最多 ${MAX_ATTACHMENTS} 个附件`); break }
      if (file.size > MAX_ATTACHMENT_BYTES) { toast(`「${file.name}」超过 20MB，已跳过`); continue }
      const mime = String(file.type || '')
      const isImage = mime.startsWith('image/')
      const kind = isImage
        ? 'image'
        : (mime.startsWith('video/') ? 'video' : (mime.startsWith('audio/') ? 'audio' : 'file'))
      const localUrl = isImage ? URL.createObjectURL(file) : ''
      const placeholder = {
        id: `local_${Date.now()}_${pending.length}`,
        fileName: file.name,
        mime: file.type,
        size: file.size,
        kind,
        url: localUrl,
        previewUrl: localUrl,
        uploading: true,
        file,
      }
      state.attachments.push(placeholder)
      pending.push(placeholder)
    }
    renderAttachments()
    for (const placeholder of pending) {
      startAttachmentUpload(placeholder)
    }
  })

  async function uploadFile(file, attempt = 0) {
    const headers = {
      'Authorization': `Bearer ${state.token}`,
      'X-Device-Id': state.device,
      'X-File-Name': encodeURIComponent(file.name),
      'Content-Type': file.type || 'application/octet-stream',
    }
    if (state.ownerToken) headers['X-Owner-Token'] = state.ownerToken
    if (state.clientId) headers['X-Client-Id'] = state.clientId
    let res
    try {
      res = await fetch(`${state.url}/api/v1/upload`, { method: 'POST', headers, body: file })
    } catch {
      // 切后台/锁屏/网络切换时连接常被系统掐断：自动重试，不用重新选文件
      if (attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)))
        return uploadFile(file, attempt + 1)
      }
      throw new Error('网络中断，上传没有完成')
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      if ((res.status >= 500 || res.status === 429 || res.status === 408) && attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)))
        return uploadFile(file, attempt + 1)
      }
      throw new Error(data.error || `HTTP ${res.status}`)
    }
    const data = await res.json()
    return {
      id: data.id,
      fileName: data.fileName,
      mime: data.mime,
      size: data.size,
      url: data.url,
      kind: String(data.mime || file.type || '').startsWith('image/')
        ? 'image'
        : (String(data.mime || file.type || '').startsWith('video/') ? 'video'
          : (String(data.mime || file.type || '').startsWith('audio/') ? 'audio' : 'file')),
    }
  }

  function renderAttachments() {
    el.attachPreview.textContent = ''
    state.attachments.forEach((att, index) => {
      const chip = document.createElement('span')
      chip.className = 'attach-chip' + (att.uploading ? ' uploading' : '') + (att.failed ? ' failed' : '')
      if (att.failed) chip.title = `上传失败：${att.error || '网络中断'}，再次发送会自动重试`
      else if (att.fileName) chip.title = att.fileName
      if (att.kind === 'image' && (att.previewUrl || att.url)) {
        const img = document.createElement('img')
        img.src = att.previewUrl || absUrl(att.url)
        img.alt = att.fileName || '图片'
        chip.appendChild(img)
      } else {
        const icon = document.createElement('span')
        icon.className = 'attach-file-icon'
        icon.textContent = fileVisual(att.fileName).label
        chip.appendChild(icon)
      }
      const name = document.createElement('span')
      name.className = 'attach-name'
      name.textContent = att.fileName || '文件'
      chip.appendChild(name)
      const removeBtn = document.createElement('button')
      removeBtn.type = 'button'
      removeBtn.textContent = '×'
      removeBtn.addEventListener('click', () => {
        const removed = state.attachments.splice(index, 1)[0]
        if (removed?.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(removed.previewUrl)
        renderAttachments()
      })
      chip.appendChild(removeBtn)
      el.attachPreview.appendChild(chip)
    })
    syncComposer()
  }

  // 附件没传上去时：移除"看起来已发出"的乐观消息，把文字和附件恢复到输入区
  function removeOptimisticMessage(id) {
    if (!id) return
    const index = state.messages.findIndex(item => item.id === id)
    if (index < 0) return
    state.messages.splice(index, 1)
    renderMessages(state.messages)
  }

  function restoreSendAttachments(attachments, resolved) {
    for (let i = 0; i < attachments.length; i += 1) {
      const item = (resolved && resolved[i]) || attachments[i]
      if (!item || state.attachments.includes(item)) continue
      item.uploading = false
      item.failed = !(resolved && resolved[i])
      if (!item.failed) item.error = ''
      state.attachments.push(item)
    }
    renderAttachments()
  }

  function restoreFailedText(text) {
    const value = String(text || '')
    if (!value) return
    const current = el.input.value
    el.input.value = current.trim() ? `${value}\n${current}` : value
    autoGrow()
  }

  async function sendMessage() {
    const text = el.input.value.trim()
    const attachments = state.attachments.slice()
    if (!text && !attachments.length) return
    if (!state.token) { openSetup(''); return }
    const clientMessageId = newClientMessageId()
    appendMessage({
      role: 'user',
      id: clientMessageId,
      text,
      attachments: attachments.map(a => ({
        id: a.id,
        fileName: a.fileName,
        mime: a.mime,
        size: a.size,
        kind: a.kind,
        mediaId: a.id,
        // 乐观消息先用本地预览，避免等服务器图片加载；刷新后改用服务器 URL
        url: a.previewUrl || absUrl(a.url),
      })),
      ts: new Date().toISOString(),
    })
    el.input.value = ''
    state.attachments = []
    renderAttachments()
    autoGrow()
    showTyping()

    const uploadTasks = attachments.map(att => {
      if (att.failed) return startAttachmentUpload(att)
      return att.uploading && att.uploadPromise ? att.uploadPromise : Promise.resolve(att)
    })
    let resolved
    try {
      resolved = await Promise.all(uploadTasks)
    } catch (err) {
      clearTyping()
      removeOptimisticMessage(clientMessageId)
      restoreSendAttachments(attachments, null)
      restoreFailedText(text)
      appendMessage({
        role: 'system',
        text: `附件上传失败，消息没有发出去，已恢复到输入框：${err.message}`,
        ts: new Date().toISOString(),
      })
      return
    }
    if (resolved.some(att => !att)) {
      clearTyping()
      removeOptimisticMessage(clientMessageId)
      restoreSendAttachments(attachments, resolved)
      restoreFailedText(text)
      appendMessage({
        role: 'system',
        text: '附件上传失败，消息没有发出去；已恢复到输入框，再点发送会自动重试。',
        ts: new Date().toISOString(),
      })
      return
    }

    const attachmentIds = resolved.map(att => att.id)
    try {
      await api('/api/v1/session/message', {
        method: 'POST',
        body: { text, attachmentIds, clientMessageId },
      })
    } catch (err) {
      clearTyping()
      queueOutgoing({ text, attachmentIds, clientMessageId })
      appendMessage({
        role: 'system',
        text: `发送失败，已加入重试队列：${err.message}`,
        ts: new Date().toISOString(),
      })
    }
  }

  el.messages.addEventListener('scroll', () => {
    updateChatScrollbar()
    if (el.messages.scrollTop < 32) loadOlder().catch(() => {})
  })

  async function refreshChatNow() {
    if (state.refreshing) return
    state.refreshing = true
    if (el.refreshChatBtn) el.refreshChatBtn.classList.add('spinning')
    try {
      // WS 不在线时顺手重连一次，避免只刷新了数据却收不到新消息
      if (state.token && !state.ws && !state.authFailed) {
        try { connect() } catch {}
      }
      await loadSession()
      await flushOutbox()
      toast('会话已刷新')
    } catch (err) {
      toast(`刷新失败：${err.message}`)
    } finally {
      state.refreshing = false
      if (el.refreshChatBtn) el.refreshChatBtn.classList.remove('spinning')
    }
  }

  if (el.refreshChatBtn) {
    el.refreshChatBtn.addEventListener('click', () => { refreshChatNow() })
  }

  if (el.scrollBottomBtn) {
    el.scrollBottomBtn.addEventListener('click', () => {
      el.messages.scrollTo({ top: el.messages.scrollHeight, behavior: 'smooth' })
      updateChatScrollbar()
    })
  }

  if (el.chatScrollbar && el.chatScrollbarThumb) {
    const track = el.chatScrollbar
    const thumb = el.chatScrollbarThumb
    const messages = el.messages
    const maxScroll = () => Math.max(0, messages.scrollHeight - messages.clientHeight)
    const scrollToTrackY = clientY => {
      const rect = track.getBoundingClientRect()
      const ratio = rect.height ? Math.min(1, Math.max(0, (clientY - rect.top) / rect.height)) : 0
      messages.scrollTop = ratio * maxScroll()
    }
    track.addEventListener('pointerdown', event => {
      if (event.target === thumb) return
      event.preventDefault()
      scrollToTrackY(event.clientY)
    })
    thumb.addEventListener('pointerdown', event => {
      event.preventDefault()
      event.stopPropagation()
      const startY = event.clientY
      const startTop = messages.scrollTop
      const trackHeight = track.clientHeight
      const thumbHeight = thumb.offsetHeight
      const total = maxScroll()
      const denominator = Math.max(1, trackHeight - thumbHeight)
      try { thumb.setPointerCapture(event.pointerId) } catch {}
      const move = moveEvent => {
        const delta = moveEvent.clientY - startY
        messages.scrollTop = Math.min(total, Math.max(0, startTop + (delta / denominator) * total))
      }
      const end = () => {
        thumb.removeEventListener('pointermove', move)
        thumb.removeEventListener('pointerup', end)
        thumb.removeEventListener('pointercancel', end)
      }
      thumb.addEventListener('pointermove', move)
      thumb.addEventListener('pointerup', end)
      thumb.addEventListener('pointercancel', end)
    })
    if (window.ResizeObserver) {
      new ResizeObserver(() => updateChatScrollbar()).observe(messages)
    }
    window.addEventListener('resize', () => updateChatScrollbar())
  }

  el.send.addEventListener('click', sendMessage)

  // 打断当前进行中的回合（状态条上的「打断」按钮）：中止后服务端把「（已打断）」发回来
  let interruptBusy = false
  async function interruptCurrentTurn() {
    if (interruptBusy || !state.token) return
    interruptBusy = true
    const btn = el.runInterrupt
    if (btn) { btn.disabled = true; btn.textContent = '打断中…' }
    try {
      await api('/api/v1/session/interrupt', { method: 'POST', body: {} })
      toast('已打断')
    } catch (err) {
      // 409 = 当前没有进行中的回合（状态条可能是残留的），顺手收起
      clearRunStatus()
      toast(err.message || '当前没有进行中的回合')
    } finally {
      interruptBusy = false
      if (btn) { btn.disabled = false; btn.textContent = '打断' }
    }
  }
  if (el.runInterrupt) el.runInterrupt.addEventListener('click', interruptCurrentTurn)

  // ── 按住说话（原生 MediaRecorder 优先；浏览器走 getUserMedia） ──────────────
  let voiceRecording = false
  let voiceStarting = false
  let pendingVoiceStop = false
  let voiceNative = false
  let voiceRecorder = null
  let voiceChunks = []
  let voiceStream = null
  let voiceStopTimer = null
  let voiceStartedAt = 0
  let voiceMode = false
  const VOICE_MAX_MS = 28000

  function syncComposer() {
    if (!el.composer) return
    const hasContent = !!el.input.value.trim() || state.attachments.length > 0
    el.composer.classList.toggle('has-content', hasContent)
  }

  function setVoiceMode(on) {
    voiceMode = !!on
    if (el.composer) el.composer.classList.toggle('voice-mode', voiceMode)
    if (el.talkBtn) el.talkBtn.classList.toggle('hidden', !voiceMode)
    if (el.voiceModeBtn) el.voiceModeBtn.setAttribute('aria-label', voiceMode ? '键盘输入' : '语音输入')
    if (voiceMode) el.input.blur()
    else el.input.focus()
  }

  function setRecordingUi(on) {
    if (!el.talkBtn) return
    el.talkBtn.classList.toggle('recording', on)
    el.talkBtn.textContent = on ? '松开 发送' : '按住 说话'
  }

  function base64ToBlob(b64, mime) {
    const bin = atob(b64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new Blob([bytes], { type: mime || 'audio/mp4' })
  }

  function queueVoiceFile(file) {
    if (state.attachments.length >= MAX_ATTACHMENTS) {
      toast(`最多 ${MAX_ATTACHMENTS} 个附件`)
      return
    }
    const placeholder = {
      id: `local_${Date.now()}_voice`,
      fileName: file.name,
      mime: file.type,
      size: file.size,
      kind: 'audio',
      url: '',
      previewUrl: '',
      uploading: true,
      file,
    }
    state.attachments.push(placeholder)
    renderAttachments()
    startAttachmentUpload(placeholder)
    sendMessage()
  }

  async function startVoiceRecording() {
    if (voiceRecording) return
    const native = window.JarvisNative
    if (native && typeof native.startRecording === 'function') {
      if (typeof native.hasMicPermission === 'function' && !native.hasMicPermission()) {
        native.requestMicPermission()
        flash('请先允许麦克风权限，再按住说话')
        return
      }
      let r = ''
      try { r = String(native.startRecording() || '') } catch (err) { r = `error:${err.message}` }
      if (r !== 'ok') {
        flash(r === 'error:permission_denied' ? '需要麦克风权限才能录音' : `录音启动失败：${r}`)
        return
      }
      voiceNative = true
      voiceRecording = true
      voiceStartedAt = Date.now()
      setRecordingUi(true)
      flash('正在录音，松开发送')
      voiceStopTimer = setTimeout(() => finishVoiceRecording(false), VOICE_MAX_MS)
      return
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      flash('当前环境不支持直接录音，请用「附件 → 语音」选择音频')
      return
    }
    try {
      voiceStarting = true
      pendingVoiceStop = false
      voiceStream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm' : ''
      voiceRecorder = mime ? new MediaRecorder(voiceStream, { mimeType: mime }) : new MediaRecorder(voiceStream)
      voiceChunks = []
      voiceRecorder.ondataavailable = e => { if (e.data && e.data.size) voiceChunks.push(e.data) }
      voiceRecorder.onstop = () => {
        const duration = Date.now() - voiceStartedAt
        const type = voiceRecorder?.mimeType || 'audio/webm'
        const blob = new Blob(voiceChunks, { type })
        if (voiceStream) { voiceStream.getTracks().forEach(t => t.stop()); voiceStream = null }
        voiceRecorder = null
        if (duration < 500) { flash('说话时间太短'); return }
        const ext = type.includes('mp4') ? 'm4a' : 'webm'
        queueVoiceFile(new File([blob], `语音_${Date.now()}.${ext}`, { type }))
      }
      voiceRecorder.start()
      voiceNative = false
      voiceRecording = true
      voiceStartedAt = Date.now()
      setRecordingUi(true)
      voiceStopTimer = setTimeout(() => finishVoiceRecording(false), VOICE_MAX_MS)
      voiceStarting = false
      if (pendingVoiceStop) { const c = pendingVoiceStop === 'cancel'; pendingVoiceStop = false; finishVoiceRecording(c) }
    } catch (err) {
      voiceStarting = false
      pendingVoiceStop = false
      flash('麦克风权限被拒绝或不可用')
    }
  }

  function finishVoiceRecording(cancel) {
    if (voiceStarting) { pendingVoiceStop = cancel ? 'cancel' : true; return }
    if (!voiceRecording) return
    voiceRecording = false
    if (voiceStopTimer) { clearTimeout(voiceStopTimer); voiceStopTimer = null }
    setRecordingUi(false)
    const duration = Date.now() - voiceStartedAt
    if (voiceNative) {
      voiceNative = false
      const native = window.JarvisNative
      try {
        if (cancel) { native.cancelRecording(); return }
        const raw = String(native.stopRecording() || '')
        const data = JSON.parse(raw)
        if (!data.ok) { flash('录音失败'); return }
        if (duration < 500) { flash('说话时间太短'); return }
        const blob = base64ToBlob(data.base64, data.mime || 'audio/mp4')
        queueVoiceFile(new File([blob], `语音_${Date.now()}.m4a`, { type: data.mime || 'audio/mp4' }))
      } catch (err) {
        flash('录音读取失败')
      }
      return
    }
    if (voiceRecorder) {
      if (cancel) {
        voiceChunks = []
        voiceStartedAt = Date.now() // 让 onstop 判定时长过短直接丢弃
        try { voiceRecorder.stop() } catch {}
        if (voiceStream) { voiceStream.getTracks().forEach(t => t.stop()); voiceStream = null }
        voiceRecorder = null
        return
      }
      try { voiceRecorder.stop() } catch {}
    }
  }

  if (el.voiceModeBtn) {
    el.voiceModeBtn.addEventListener('click', () => setVoiceMode(!voiceMode))
  }
  if (el.talkBtn) {
    el.talkBtn.addEventListener('pointerdown', event => {
      if (event.button !== undefined && event.button !== 0) return
      event.preventDefault()
      try { el.talkBtn.setPointerCapture?.(event.pointerId) } catch {}
      startVoiceRecording()
    })
    el.talkBtn.addEventListener('pointerup', event => {
      event.preventDefault()
      finishVoiceRecording(false)
    })
    el.talkBtn.addEventListener('pointercancel', () => finishVoiceRecording(true))
    el.talkBtn.addEventListener('contextmenu', event => event.preventDefault())
  }
  el.input.addEventListener('keydown', event => {
    // 手机上没有 Shift；Enter 只换行，发送统一走按钮。
    // 桌面端保留 Ctrl/Cmd + Enter 快捷发送。
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault()
      sendMessage()
    }
  })
  el.input.addEventListener('input', autoGrow)

  function autoGrow() {
    el.input.style.height = 'auto'
    // 4 行 * 21px 行高 + 20px 内边距
    el.input.style.height = Math.min(el.input.scrollHeight, 104) + 'px'
    syncComposer()
  }

  // ── tools ───────────────────────────────────────────────────────────────

  let toolSearchTimer = null
  el.toolSearch.addEventListener('input', () => {
    clearTimeout(toolSearchTimer)
    toolSearchTimer = setTimeout(() => {
      state.toolQuery = el.toolSearch.value.trim()
      loadTools()
    }, 220)
  })
  el.toolScope.addEventListener('click', event => {
    const btn = event.target.closest('button[data-scope]')
    if (!btn) return
    state.toolScope = btn.dataset.scope
    for (const b of el.toolScope.querySelectorAll('button')) b.classList.toggle('active', b === btn)
    renderTools()
  })

  async function loadTools() {
    if (!state.token) return
    if (!state.me) {
      try { await loadMe() } catch {}
    }
    try {
      const data = await api(`/api/v1/tools?q=${encodeURIComponent(state.toolQuery)}`)
      state.tools = Array.isArray(data.tools) ? data.tools : []
      renderTools()
    } catch (err) {
      el.toolList.textContent = ''
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.textContent = `工具加载失败：${err.message}`
      el.toolList.appendChild(empty)
      el.toolCount.textContent = '—'
    }
  }

  function toolIsExternal(tool) {
    return tool?.class === 'external' || tool?.source === 'external' || tool?.source === 'native'
  }

  function renderTools() {
    const meId = state.me?.principalId || ''
    const tools = state.tools.filter(tool => {
      if (state.toolScope === 'my') {
        // 「我的」= 当前账号创建/拥有的 Jarvis 工具（含放在系统目录但带 ownerId 的工具）。
        return !toolIsExternal(tool) && tool.source === 'user' && !!meId && tool.ownerId === meId
      }
      return true
    })
    if (state.expandedToolId && !tools.some(tool => tool.id === state.expandedToolId)) {
      state.expandedToolId = null
      state.toolDetail = null
    }
    el.toolCount.textContent = `${tools.length} 个`
    el.toolList.textContent = ''
    if (!tools.length) {
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.textContent = state.toolQuery
        ? '没有匹配的工具'
        : (state.toolScope === 'my' ? '你还没有创建自己的工具' : '还没有工具')
      el.toolList.appendChild(empty)
      return
    }

    const groups = state.toolScope === 'my'
      ? [{ id: 'jarvis', label: '我的 Jarvis 工具', hint: '你创建或拥有的本地工具', tools }]
      : [
          {
            id: 'jarvis',
            label: 'Jarvis 工具',
            hint: '本地工具，包括系统工具和你创建的工具',
            tools: tools.filter(tool => !toolIsExternal(tool)),
          },
          {
            id: 'external',
            label: '外接工具',
            hint: '全局统一提供；启用状态只对你生效，普通用户不能修改定义',
            tools: tools.filter(tool => toolIsExternal(tool)),
          },
        ]

    for (const group of groups) {
      if (!group.tools.length) continue
      const section = document.createElement('section')
      section.className = 'tool-group'
      const head = document.createElement('div')
      head.className = 'tool-group-head'
      const title = document.createElement('div')
      title.className = 'tool-group-title'
      title.textContent = group.label
      const hint = document.createElement('div')
      hint.className = 'tool-group-hint'
      hint.textContent = group.hint
      head.appendChild(title)
      head.appendChild(hint)
      section.appendChild(head)
      for (const tool of group.tools) section.appendChild(buildToolItem(tool))
      el.toolList.appendChild(section)
    }
  }

  function buildToolItem(tool) {
    const item = document.createElement('div')
    item.className = 'tool-item'
      + (state.expandedToolId === tool.id ? ' expanded' : '')
      + (tool.enabled ? '' : ' disabled')

    const row = document.createElement('div')
    row.className = 'tool-row'
    row.addEventListener('click', () => toggleToolExpand(tool.id))

    const icon = document.createElement('div')
    icon.className = 'tool-icon'
    icon.textContent = tool.icon || '🧰'
    row.appendChild(icon)

    const info = document.createElement('div')
    info.className = 'tool-info'
    const nameLine = document.createElement('div')
    nameLine.className = 'tool-name-line'
    const name = document.createElement('span')
    name.className = 'tool-name'
    name.textContent = tool.name || tool.id
    nameLine.appendChild(name)
    info.appendChild(nameLine)

    const desc = document.createElement('div')
    desc.className = 'tool-desc tool-desc-collapsed'
    desc.textContent = toolDisplayDescription(tool)
    info.appendChild(desc)

    const meta = document.createElement('div')
    meta.className = 'tool-meta'
    const external = toolIsExternal(tool)
    meta.appendChild(badge(external ? '外接' : 'Jarvis', external ? 'external' : (tool.source === 'user' ? 'user' : 'system')))
    if (tool.risk === 'high' || tool.risk === 'medium') meta.appendChild(badge(tool.risk === 'high' ? '高风险' : '中风险', tool.risk))
    if (!tool.available) meta.appendChild(badge('待接入', 'off'))
    if (!tool.enabled) meta.appendChild(badge('已停用', 'off'))
    info.appendChild(meta)
    row.appendChild(info)

    const toggle = document.createElement('button')
    const canToggle = tool.available !== false
    toggle.className = 'tool-toggle' + (tool.enabled ? ' on' : '')
    toggle.disabled = !canToggle
    toggle.title = canToggle ? (tool.enabled ? '停用' : '启用') : '待接入'
    toggle.addEventListener('click', async event => {
      event.stopPropagation()
      if (!canToggle) return
      try {
        await api(`/api/v1/tools/${encodeURIComponent(tool.id)}`, {
          method: 'PUT',
          body: { enabled: !tool.enabled },
        })
        tool.enabled = !tool.enabled
        if (state.toolDetail?.id === tool.id) state.toolDetail.enabled = tool.enabled
        renderTools()
      } catch (err) {
        toast(`操作失败：${err.message}`)
      }
    })
    row.appendChild(toggle)

    const chevron = document.createElement('span')
    chevron.className = 'tool-chevron'
    chevron.textContent = '⌄'
    row.appendChild(chevron)
    item.appendChild(row)

    if (state.expandedToolId === tool.id) {
      const panel = document.createElement('div')
      panel.className = 'tool-expanded'
      panel.addEventListener('click', event => event.stopPropagation())
      if (!state.toolDetail || state.toolDetail.id !== tool.id) {
        panel.textContent = '加载配置…'
      } else {
        renderToolExpanded(panel, state.toolDetail)
      }
      item.appendChild(panel)
    }
    return item
  }

  async function toggleToolExpand(id) {
    if (state.expandedToolId === id) {
      state.expandedToolId = null
      state.toolDetail = null
      renderTools()
      return
    }
    state.expandedToolId = id
    state.toolDetail = null
    renderTools()
    try {
      const data = await api(`/api/v1/tools/${encodeURIComponent(id)}`)
      if (state.expandedToolId !== id) return
      state.toolDetail = data.tool
      renderTools()
    } catch (err) {
      toast(`工具详情加载失败：${err.message}`)
      state.expandedToolId = null
      state.toolDetail = null
      renderTools()
    }
  }

  // 前端只展示给用户看的一句话简介；description 是给模型的能力说明，可能很长。
  function toolDisplayDescription(tool) {
    return tool.summary || tool.description || '无描述'
  }

  function renderToolExpanded(panel, tool) {
    const external = toolIsExternal(tool)
    const canEditConfig = !external && tool.configEditable === true
    const desc = document.createElement('p')
    desc.className = 'tool-detail-desc'
    desc.textContent = toolDisplayDescription(tool)
    panel.appendChild(desc)

    if (!tool.available) {
      const note = document.createElement('div')
      note.className = 'tool-unavailable'
      note.textContent = external
        ? '这个外接工具还处于待接入阶段；当前只能查看，不能启用。'
        : '这个工具还处于待接入阶段；可以先保存配置，等原生/外部 SDK 接入后使用。'
      panel.appendChild(note)
    }

    const enabledLabel = document.createElement('label')
    enabledLabel.className = 'check-row'
    const enabled = document.createElement('input')
    enabled.type = 'checkbox'
    enabled.id = `toolEnabled_${tool.id}`
    enabled.checked = !!tool.enabled
    enabled.disabled = tool.available === false
    enabledLabel.appendChild(enabled)
    const enabledText = document.createElement('span')
    enabledText.textContent = tool.available === false ? '待接入，暂不可启用' : '启用此工具'
    enabledLabel.appendChild(enabledText)
    panel.appendChild(enabledLabel)

    if (external) {
      const note = document.createElement('p')
      note.className = 'hint'
      note.textContent = tool.configEditable
        ? '外接工具由主人统一提供；本期暂无可编辑的配置项。'
        : '外接工具由主人统一配置；你只能启用或停用。'
      panel.appendChild(note)
    } else if (canEditConfig) {
      const fields = Array.isArray(tool.configFields) ? tool.configFields : []
      if (fields.length) {
        for (const field of fields) {
          const wrap = document.createElement('div')
          wrap.className = 'tool-config-field'
          const label = document.createElement('label')
          label.textContent = field.label || field.key
          const input = document.createElement('input')
          input.id = `toolCfg_${tool.id}_${field.key}`
          input.type = field.secret ? 'password' : 'text'
          input.value = field.secret ? '' : (tool.config?.[field.key] || '')
          input.placeholder = field.secret
            ? (tool.hasSecrets?.[field.key] ? '已配置，留空保持不变' : (field.placeholder || '填写密钥'))
            : (field.placeholder || '')
          label.appendChild(input)
          wrap.appendChild(label)
          panel.appendChild(wrap)
        }
      } else {
        const hint = document.createElement('p')
        hint.className = 'hint'
        hint.textContent = '这个工具没有需要配置的字段。'
        panel.appendChild(hint)
      }
    } else {
      const hint = document.createElement('p')
      hint.className = 'hint'
      hint.textContent = '这个工具没有需要配置的字段。'
      panel.appendChild(hint)
    }

    if (tool.available === false) return

    const actions = document.createElement('div')
    actions.className = 'tool-expanded-actions'
    const save = document.createElement('button')
    save.className = 'primary-btn'
    save.textContent = canEditConfig ? '保存配置' : '保存启用状态'
    save.addEventListener('click', async event => {
      event.stopPropagation()
      const config = {}
      const secrets = {}
      if (canEditConfig) {
        for (const field of (tool.configFields || [])) {
          const input = $(`toolCfg_${tool.id}_${field.key}`)
          if (!input) continue
          if (field.secret) {
            if (input.value) secrets[field.key] = input.value
          } else {
            config[field.key] = input.value
          }
        }
      }
      const enabledEl = $(`toolEnabled_${tool.id}`)
      const body = { enabled: !!enabledEl?.checked }
      if (canEditConfig) {
        body.config = config
        body.secrets = secrets
      }
      try {
        await api(`/api/v1/tools/${encodeURIComponent(tool.id)}`, {
          method: 'PUT',
          body,
        })
        toast(`「${tool.name || tool.id}」已保存`)
        state.expandedToolId = null
        state.toolDetail = null
        await loadTools()
      } catch (err) {
        toast(`保存失败：${err.message}`)
      }
    })
    actions.appendChild(save)
    panel.appendChild(actions)
  }

  function sourceLabel(source) {
    return ({ system: 'Jarvis', user: '我的 Jarvis', external: '外接', native: '外接' })[source] || source || '工具'
  }
  function badge(text, cls) {
    const span = document.createElement('span')
    span.className = 'badge' + (cls ? ' ' + cls : '')
    span.textContent = text
    return span
  }

  async function openTool(id) {
    try {
      const data = await api(`/api/v1/tools/${encodeURIComponent(id)}`)
      state.toolDetail = data.tool
      renderToolModal(data.tool)
      el.toolModal.classList.remove('hidden')
    } catch (err) {
      toast(`工具详情加载失败：${err.message}`)
    }
  }

  function renderToolModal(tool) {
    el.toolModalTitle.textContent = tool.name || tool.id
    el.toolModalBody.textContent = ''

    const head = document.createElement('div')
    head.className = 'tool-detail-head'
    const icon = document.createElement('div')
    icon.className = 'tool-detail-icon'
    icon.textContent = tool.icon || '🧰'
    head.appendChild(icon)
    const headInfo = document.createElement('div')
    const title = document.createElement('div')
    title.className = 'tool-name'
    title.textContent = tool.name || tool.id
    headInfo.appendChild(title)
    const meta = document.createElement('div')
    meta.className = 'tool-meta'
    meta.appendChild(badge(sourceLabel(tool.source), tool.source))
    if (tool.risk) meta.appendChild(badge(tool.risk === 'high' ? '高风险' : (tool.risk === 'medium' ? '中风险' : '低风险'), tool.risk))
    if (!tool.available) meta.appendChild(badge('待接入', 'off'))
    headInfo.appendChild(meta)
    head.appendChild(headInfo)
    el.toolModalBody.appendChild(head)

    const desc = document.createElement('p')
    desc.className = 'tool-detail-desc'
    desc.textContent = toolDisplayDescription(tool)
    el.toolModalBody.appendChild(desc)

    if (!tool.available) {
      const note = document.createElement('div')
      note.className = 'tool-unavailable'
      note.textContent = '这个工具还处于待接入阶段；可以先保存配置，等原生/外部 SDK 接入后使用。'
      el.toolModalBody.appendChild(note)
    }

    const enabledLabel = document.createElement('label')
    enabledLabel.className = 'check-row'
    const enabled = document.createElement('input')
    enabled.type = 'checkbox'
    enabled.id = 'toolEnabled'
    enabled.checked = !!tool.enabled
    enabledLabel.appendChild(enabled)
    const enabledText = document.createElement('span')
    enabledText.textContent = '启用此工具'
    enabledLabel.appendChild(enabledText)
    el.toolModalBody.appendChild(enabledLabel)

    const fields = Array.isArray(tool.configFields) ? tool.configFields : []
    if (fields.length) {
      for (const field of fields) {
        const wrap = document.createElement('div')
        wrap.className = 'tool-config-field'
        const label = document.createElement('label')
        label.textContent = field.label || field.key
        const input = document.createElement('input')
        input.id = `toolCfg_${field.key}`
        input.type = field.secret ? 'password' : 'text'
        input.value = field.secret ? '' : (tool.config?.[field.key] || '')
        input.placeholder = field.secret
          ? (tool.hasSecrets?.[field.key] ? '已配置，留空保持不变' : (field.placeholder || '填写密钥'))
          : (field.placeholder || '')
        label.appendChild(input)
        wrap.appendChild(label)
        el.toolModalBody.appendChild(wrap)
      }
    } else {
      const hint = document.createElement('p')
      hint.className = 'hint'
      hint.textContent = '这个工具没有需要配置的字段。'
      el.toolModalBody.appendChild(hint)
    }
  }

  el.approvalAllow?.addEventListener('click', () => decideApproval('allow'))
  el.approvalDeny?.addEventListener('click', () => decideApproval('deny'))

  el.toolCancel.addEventListener('click', () => el.toolModal.classList.add('hidden'))
  el.toolSave.addEventListener('click', async () => {
    const tool = state.toolDetail
    if (!tool) return
    const config = {}
    const secrets = {}
    for (const field of (tool.configFields || [])) {
      const input = $(`toolCfg_${field.key}`)
      if (!input) continue
      if (field.secret) {
        if (input.value) secrets[field.key] = input.value
      } else {
        config[field.key] = input.value
      }
    }
    const enabledEl = $('toolEnabled')
    try {
      await api(`/api/v1/tools/${encodeURIComponent(tool.id)}`, {
        method: 'PUT',
        body: { enabled: !!enabledEl?.checked, config, secrets },
      })
      el.toolModal.classList.add('hidden')
      await loadTools()
    } catch (err) {
      toast(`保存失败：${err.message}`)
    }
  })

  // ── usage ───────────────────────────────────────────────────────────────

  function syncUsageInputs() {
    if (el.usageFrom) el.usageFrom.value = state.usageFrom
    if (el.usageTo) el.usageTo.value = state.usageTo
  }

  function setActiveGranularity() {
    for (const button of el.usageGranularity.querySelectorAll('button')) {
      button.classList.toggle('active', button.dataset.granularity === state.usageGranularity)
    }
  }

  syncUsageInputs()
  setActiveGranularity()

  el.usageGranularity.addEventListener('click', event => {
    const button = event.target.closest('button[data-granularity]')
    if (!button) return
    state.usageGranularity = button.dataset.granularity
    const { fromKey, toKey } = usagePresetKeys(state.usageGranularity)
    state.usageFrom = fromKey
    state.usageTo = toKey
    syncUsageInputs()
    setActiveGranularity()
    resetUsagePeriod()
  })

  function onUsageRangeChange() {
    const fromKey = el.usageFrom?.value || todayKey()
    let toKey = el.usageTo?.value || fromKey
    if (toKey < fromKey) toKey = fromKey
    state.usageFrom = fromKey
    state.usageTo = toKey
    // 手动改日期 = 自定义区间，取消预设按钮的选中态
    state.usageGranularity = 'custom'
    syncUsageInputs()
    setActiveGranularity()
    resetUsagePeriod()
  }

  el.usageFrom?.addEventListener('change', onUsageRangeChange)
  el.usageTo?.addEventListener('change', onUsageRangeChange)

  el.usageDetailsToggle.addEventListener('click', () => {
    state.usageDetailsOpen = !state.usageDetailsOpen
    if (state.usageDetailsOpen && !state.usageMessagesLoaded) {
      loadUsageMessagesPage(true).catch(() => {})
    }
    renderUsage()
  })

  el.views.usage?.addEventListener('scroll', () => {
    if (!state.usageDetailsOpen || state.usageMessagesLoading || !state.usageMessagesMore || !state.usageMessagesLoaded) return
    const node = el.views.usage
    if (node.scrollTop + node.clientHeight >= node.scrollHeight - 160) {
      loadUsageMessagesPage(false).catch(() => {})
    }
  }, { passive: true })

  el.usagePriceSave?.addEventListener('click', () => { saveUsagePricing() })

  function resetUsagePeriod() {
    state.usageSummary = null
    state.usageError = ''
    state.usageDetailsOpen = false
    state.usageMessageOpen = {}
    state.usageMessageCalls = {}
    state.usageMessages = []
    state.usageMessagesLoaded = false
    state.usageMessagesLoading = false
    state.usageMessagesMore = false
    state.usageMessagesBefore = null
    state.usageMessagesError = ''
    state.usageMessageTotal = 0
    state.usageFetchedAt = 0
    renderUsage()
    loadUsage()
  }

  function usageEmpty(target, text) {
    target.textContent = ''
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent = text
    target.appendChild(empty)
  }

  // 缓存读利用率 = 缓存命中 token / 全部输入 token（含命中、未命中与缓存写）
  function usageCacheRate(record) {
    const read = Number(record?.cacheReadTokens) || 0
    const totalInput = (Number(record?.inputTokens) || 0) + read + (Number(record?.cacheWriteTokens) || 0)
    if (!totalInput) return null
    return read / totalInput * 100
  }

  function formatCacheRate(record, prefix = '缓存读') {
    const rate = usageCacheRate(record)
    return rate == null ? '' : `${prefix} ${rate.toFixed(1)}%`
  }

  function usageTokenTotal(record) {
    return (record.inputTokens || 0)
      + (record.outputTokens || 0)
      + (record.cacheReadTokens || 0)
      + (record.cacheWriteTokens || 0)
  }

  // MCP 工具名太长，转成人类可读的短标签；完整原名放在 title 里。
  function usageToolLabel(raw) {
    const name = String(raw || '').trim()
    if (!name) return ''
    if (!name.startsWith('mcp__')) return name
    let parts = name.slice(5).split('__').filter(Boolean)
    if (parts.length >= 2) {
      const half = parts.length / 2
      if (Number.isInteger(half) && parts.slice(0, half).join('__') === parts.slice(half).join('__')) {
        parts = parts.slice(0, half)
      }
    }
    parts = parts.filter((part, index) => index === 0 || part !== parts[index - 1])
    return parts.join('·') || name
  }

  function usageToolList(tools) {
    const counts = new Map()
    for (const raw of Array.isArray(tools) ? tools : []) {
      const name = String(raw || '').trim()
      if (!name) continue
      counts.set(name, (counts.get(name) || 0) + 1)
    }
    return [...counts.entries()].map(([name, count]) => ({ name, count }))
  }

  // 工具列表压成一行文本：Bash、WebSearch×2、android_native·android_sms
  function usageToolLine(tools) {
    const list = usageToolList(tools)
    if (!list.length) return ''
    return list
      .map(item => `${usageToolLabel(item.name)}${item.count > 1 ? `×${item.count}` : ''}`)
      .join('、')
  }

  function usageTokenChips(record) {
    const row = document.createElement('div')
    row.className = 'usage-token-row'
    const add = (label, value) => {
      if (!value) return
      const chip = document.createElement('span')
      chip.className = 'usage-token-chip'
      chip.textContent = `${label} ${formatTokens(value)}`
      row.appendChild(chip)
    }
    add('入', record.inputTokens)
    add('出', record.outputTokens)
    add('缓存读', record.cacheReadTokens)
    add('缓存写', record.cacheWriteTokens)
    return row
  }

  async function loadUsagePricing() {
    if (!state.token) return
    try {
      const data = await api('/api/v1/usage/pricing')
      applyUsagePricing(data.pricing)
    } catch {}
  }

  function applyUsagePricing(pricing) {
    state.usagePricing = pricing || null
    const p = pricing || {}
    if (el.usagePriceInput) el.usagePriceInput.value = p.input || ''
    if (el.usagePriceOutput) el.usagePriceOutput.value = p.output || ''
    if (el.usagePriceCacheRead) el.usagePriceCacheRead.value = p.cacheRead || ''
    if (el.usagePriceCacheWrite) el.usagePriceCacheWrite.value = p.cacheWrite || ''
    if (el.usagePriceCurrency) el.usagePriceCurrency.value = p.currency === 'CNY' ? 'CNY' : 'USD'
    if (el.usagePriceStatus && !pricing) {
      el.usagePriceStatus.textContent = '未配置价格，填入后显示估算费用'
    }
  }

  async function saveUsagePricing() {
    if (!state.token) return
    const body = {
      input: Number(el.usagePriceInput?.value) || 0,
      output: Number(el.usagePriceOutput?.value) || 0,
      cacheRead: Number(el.usagePriceCacheRead?.value) || 0,
      cacheWrite: Number(el.usagePriceCacheWrite?.value) || 0,
      currency: el.usagePriceCurrency?.value === 'CNY' ? 'CNY' : 'USD',
    }
    if (el.usagePriceStatus) el.usagePriceStatus.textContent = '保存中…'
    try {
      const data = await api('/api/v1/usage/pricing', { method: 'PUT', body })
      applyUsagePricing(data.pricing)
      // 价格变了，旧的费用结果作废
      remove(KEYS.usageCache)
      state.usageFetchedAt = 0
      if (el.usagePriceStatus) el.usagePriceStatus.textContent = '已保存'
      await loadUsage()
    } catch (err) {
      if (el.usagePriceStatus) el.usagePriceStatus.textContent = `保存失败：${err.message}`
    }
  }

  const USAGE_CACHE_TTL_MS = 6 * 3600 * 1000

  function loadUsageCache(requestKey) {
    try {
      const raw = read(KEYS.usageCache, '')
      if (!raw) return null
      const data = JSON.parse(raw)
      if (!data || data.v !== 1 || data.url !== state.url || data.key !== requestKey) return null
      if (!data.summary) return null
      if (Date.now() - (Date.parse(data.savedAt) || 0) > USAGE_CACHE_TTL_MS) return null
      return data.summary
    } catch {
      return null
    }
  }

  function saveUsageCache(requestKey, summary) {
    try {
      write(KEYS.usageCache, JSON.stringify({
        v: 1,
        url: state.url,
        key: requestKey,
        summary,
        savedAt: new Date().toISOString(),
      }))
    } catch {}
  }

  function loadUsagePresetCache() {
    try {
      const raw = read(KEYS.usagePresets, '')
      if (!raw) return null
      const data = JSON.parse(raw)
      if (!data || data.v !== 1 || data.url !== state.url || data.dateKey !== todayKey()) return null
      if (!data.presets || typeof data.presets !== 'object') return null
      return data.presets
    } catch {
      return null
    }
  }

  function saveUsagePresetCache(presets) {
    if (!presets || typeof presets !== 'object') return
    try {
      const prev = loadUsagePresetCache() || {}
      write(KEYS.usagePresets, JSON.stringify({
        v: 1,
        url: state.url,
        dateKey: todayKey(),
        presets: { ...prev, ...presets },
        savedAt: new Date().toISOString(),
      }))
    } catch {}
  }

  function adoptUsageMessagesFromSummary(summary) {
    if (state.usageMessagesLoaded) return
    const first = Array.isArray(summary?.messages) ? summary.messages : []
    const total = Number(summary?.messageTotal || 0)
    state.usageMessages = first
    state.usageMessagesLoaded = first.length > 0 || total === 0
    state.usageMessagesMore = total > first.length
    state.usageMessagesBefore = first.length ? (first[first.length - 1].firstTs || null) : null
    state.usageMessageTotal = total
  }

  async function loadUsage() {
    if (!state.token) return
    const { from, to } = currentUsageRange()
    // 首屏只取统计 + 最近 20 轮（点开明细直接显示）；更早的用分页接口再拉
    const baseQuery = new URLSearchParams({
      from: from.toISOString(),
      to: to.toISOString(),
      messageLimit: '20',
    })
    const requestKey = baseQuery.toString()
    const presetKey = ['today', 'week', 'month', 'all'].includes(state.usageGranularity)
      ? state.usageGranularity
      : ''
    const presetCache = loadUsagePresetCache()

    // 先渲染本地缓存，网络请求在后台进行（Tailscale 慢也不阻塞首屏）
    const cached = loadUsageCache(requestKey)
    if (cached) {
      state.usageSummary = cached
      state.usageError = ''
      if (cached.pricing) applyUsagePricing(cached.pricing)
      adoptUsageMessagesFromSummary(cached)
      renderUsage()
    } else if (presetKey && presetCache?.[presetKey]) {
      const preset = presetCache[presetKey]
      state.usageSummary = preset
      state.usageError = ''
      if (preset.pricing) applyUsagePricing(preset.pricing)
      adoptUsageMessagesFromSummary(preset)
      renderUsage()
    } else if (!state.usageSummary || state.usageRequestKey !== requestKey) {
      state.usageSummary = null
      renderUsage()
    }
    if (!state.usagePricing && !cached?.pricing && !presetCache?.[presetKey]?.pricing) {
      loadUsagePricing().catch(() => {})
    }

    // 同一区间 30 秒内刚拉过就跳过重复请求
    if (state.usageRequestKey === requestKey && Date.now() - (state.usageFetchedAt || 0) < 30000) return

    // 当天第一次打开时，一次把四个预设的总量都带回来，之后切换零等待
    const fetchQuery = new URLSearchParams(baseQuery)
    if (!presetCache) fetchQuery.set('presets', '1')

    state.usageRequestKey = requestKey
    try {
      const data = await api(`/api/v1/usage/summary?${fetchQuery.toString()}`)
      if (state.usageRequestKey !== requestKey) return
      state.usageSummary = data.summary
      state.usageError = ''
      state.usageFetchedAt = Date.now()
      if (data.summary?.pricing) applyUsagePricing(data.summary.pricing)
      adoptUsageMessagesFromSummary(data.summary)
      if (data.presets) saveUsagePresetCache(data.presets)
      if (presetKey) saveUsagePresetCache({ [presetKey]: data.summary })
      saveUsageCache(requestKey, data.summary)
      renderUsage()
    } catch (err) {
      if (state.usageRequestKey !== requestKey) return
      // 有本地缓存时保留旧画面，不因网络失败清空
      if (!cached) {
        state.usageSummary = null
        state.usageError = err.message
      }
      renderUsage()
    }
  }

  function renderUsage() {
    const s = state.usageSummary
    const data = s || {}
    const pricing = data.pricing || state.usagePricing
    const { from, to } = currentUsageRange()
    el.usagePeriodLabel.textContent = usagePeriodLabel(state.usageGranularity, from, to)

    el.usageCards.textContent = ''
    const totalTokens = usageTokenTotal(data)
    const cards = [
      ['对话轮数', s ? formatTokenExact(data.messageTotal) : '—'],
      ['LLM 调用', s ? formatTokenExact(data.llmCalls) : '—'],
      ['输入 Token', s ? formatTokenExact(data.inputTokens) : '—'],
      ['输出 Token', s ? formatTokenExact(data.outputTokens) : '—'],
      ['缓存读 Token', s ? formatTokenExact(data.cacheReadTokens) : '—'],
      ['总 Token', s ? formatTokenExact(totalTokens) : '—'],
      ['估算费用', s && pricing ? formatCost(data.estimatedCost, pricing.currency) : '—'],
    ]
    for (const [label, value] of cards) {
      const card = document.createElement('div')
      card.className = 'stat-card'
      const l = document.createElement('div')
      l.className = 'stat-label'
      l.textContent = label
      const v = document.createElement('div')
      v.className = 'stat-value'
      v.textContent = value
      card.appendChild(l)
      card.appendChild(v)
      el.usageCards.appendChild(card)
    }

    if (s) {
      const parts = [
        `活跃 ${data.activeDays || 0} 天`,
        `平均耗时 ${formatDuration(data.avgLatencyMs)}`,
      ]
      if (data.legacyTurns) parts.push(`历史部分按 ${formatTokenExact(data.legacyTurns)} 轮整轮汇总`)
      if (data.cacheWriteTokens) parts.push(`缓存写 ${formatTokens(data.cacheWriteTokens)}`)
      if (data.errors) parts.push(`失败 ${data.errors} 次`)
      if (data.generatedAt) parts.push(`统计截至 ${formatTime(data.generatedAt)}`)
      parts.push(pricing ? '费用按价格表估算' : '未配置价格')
      el.usageMeta.textContent = parts.join(' · ')
    } else {
      el.usageMeta.textContent = ''
    }

    const byModel = Object.entries(data.byModel || {})
      .map(([name, value]) => ({
        name,
        ...value,
        tokens: (value.inputTokens || 0)
          + (value.outputTokens || 0)
          + (value.cacheReadTokens || 0)
          + (value.cacheWriteTokens || 0),
      }))
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 8)
    const max = Math.max(1, ...byModel.map(item => item.tokens))
    el.usageChart.textContent = ''
    if (!s) {
      usageEmpty(el.usageChart, state.usageError ? `加载失败：${state.usageError}` : '正在加载用量…')
    } else if (!byModel.length) {
      usageEmpty(el.usageChart, '这个时间段还没有调用记录')
    } else {
      for (const item of byModel) {
        const row = document.createElement('div')
        row.className = 'bar-row'
        const nameEl = document.createElement('div')
        nameEl.className = 'bar-name'
        nameEl.textContent = item.name
        const costText = pricing && item.estimatedCost != null
          ? ` · ≈ ${formatCost(item.estimatedCost, pricing.currency)}`
          : ''
        nameEl.title = `${formatTokenExact(item.tokens)} tokens · ${item.calls || 0} 次/轮${costText}`
        const track = document.createElement('div')
        track.className = 'bar-track'
        const fill = document.createElement('div')
        fill.className = 'bar-fill'
        fill.style.width = `${Math.max(4, item.tokens / max * 100)}%`
        track.appendChild(fill)
        const value = document.createElement('div')
        value.className = 'bar-value'
        value.textContent = `${formatTokens(item.tokens)} tok`
        row.appendChild(nameEl)
        row.appendChild(track)
        row.appendChild(value)
        el.usageChart.appendChild(row)
      }
    }

    const total = Number(data.messageTotal || state.usageMessageTotal || 0)
    updateUsageMessageHead()
    el.usageDetailsToggle.textContent = state.usageDetailsOpen ? '收起' : '查看详情'
    el.usageDetailsToggle.disabled = !s || !total
    el.usageMessages.classList.toggle('hidden', !state.usageDetailsOpen)
    renderUsageMessages()
  }

  function updateUsageMessageHead() {
    const data = state.usageSummary
    const total = Number(data?.messageTotal || state.usageMessageTotal || 0)
    const loadedCount = state.usageMessages.length
    const note = state.usageDetailsOpen && loadedCount && total > loadedCount
      ? ` · 已加载最近 ${loadedCount} 轮`
      : ''
    el.usageMessageCount.textContent = data ? `共 ${total} 轮${note}` : ''
  }

  /** 对话明细分页：reset=true 拉第一页，否则用 before 加载更早。 */
  async function loadUsageMessagesPage(reset = false) {
    if (!state.token || state.usageMessagesLoading) return
    if (!reset && !state.usageMessagesMore) return
    state.usageMessagesLoading = true
    if (reset) {
      state.usageMessages = []
      state.usageMessagesLoaded = false
      state.usageMessagesMore = false
      state.usageMessagesBefore = null
      state.usageMessagesError = ''
    }
    renderUsageMessages()
    const { from, to } = currentUsageRange()
    const query = new URLSearchParams({
      from: from.toISOString(),
      to: to.toISOString(),
      limit: '20',
    })
    if (!reset && state.usageMessagesBefore) query.set('before', state.usageMessagesBefore)
    try {
      const data = await api(`/api/v1/usage/messages?${query.toString()}`)
      const page = Array.isArray(data.messages) ? data.messages : []
      state.usageMessages = reset ? page : state.usageMessages.concat(page)
      state.usageMessagesMore = !!data.hasMore
      state.usageMessagesBefore = data.nextBefore || (page.length ? page[page.length - 1].firstTs : null)
      state.usageMessagesLoaded = true
      state.usageMessageTotal = Number(data.messageTotal || state.usageMessageTotal || 0)
    } catch (err) {
      if (reset) {
        state.usageMessages = []
        state.usageMessagesError = err.message
        state.usageMessagesLoaded = true
      }
    } finally {
      state.usageMessagesLoading = false
      // 只更新明细列表和计数，避免每次翻页都重绘统计卡片与图表
      updateUsageMessageHead()
      renderUsageMessages()
    }
  }

  function renderUsageMessages() {
    const data = state.usageSummary
    const pricing = data?.pricing || state.usagePricing
    el.usageMessages.textContent = ''
    if (!state.usageDetailsOpen) return
    if (!data) {
      usageEmpty(el.usageMessages, state.usageError
        ? `消息明细加载失败：${state.usageError}`
        : '正在加载消息明细…')
      return
    }
    if (state.usageMessagesError) {
      usageEmpty(el.usageMessages, `对话明细加载失败：${state.usageMessagesError}`)
      return
    }
    if (!state.usageMessagesLoaded) {
      usageEmpty(el.usageMessages, '正在加载对话明细…')
      return
    }
    const messages = state.usageMessages
    if (!messages.length) {
      usageEmpty(el.usageMessages, '这个时间段还没有消息')
      return
    }
    for (const message of messages) {
      const card = document.createElement('div')
      card.className = 'usage-message'
      const head = document.createElement('button')
      head.type = 'button'
      head.className = 'usage-message-head'

      const main = document.createElement('div')
      main.className = 'usage-message-main'
      const preview = document.createElement('div')
      preview.className = 'usage-message-preview'
      preview.textContent = message.preview
        || (message.level === 'turn'
          ? `历史对话 · ${formatTime(message.firstTs)}`
          : '对话（无预览）')
      const sub = document.createElement('div')
      sub.className = 'usage-message-sub'
      const parts = [formatTime(message.firstTs)]
      if (message.calls) parts.push(`${formatTokenExact(message.calls)} 次 LLM 调用`)
      else parts.push(`${formatTokenExact(message.legacyTurns || message.turnRecords)} 轮整轮汇总`)
      sub.textContent = parts.join(' · ')
      main.appendChild(preview)
      main.appendChild(sub)

      const right = document.createElement('div')
      right.className = 'usage-message-right'
      const total = document.createElement('div')
      total.className = 'usage-message-total'
      total.textContent = `${formatTokenExact(message.totalTokens || 0)} tok`
      right.appendChild(total)
      const rateText = formatCacheRate(message)
      if (rateText) {
        const rate = document.createElement('div')
        rate.className = 'usage-message-sub'
        rate.textContent = rateText
        right.appendChild(rate)
      }
      if (pricing && message.estimatedCost != null) {
        const cost = document.createElement('div')
        cost.className = 'usage-message-cost'
        cost.textContent = `≈ ${formatCost(message.estimatedCost, pricing.currency)}`
        right.appendChild(cost)
      }

      const chevron = document.createElement('span')
      chevron.className = 'usage-message-chevron'
      chevron.textContent = state.usageMessageOpen[message.turnId] ? '▾' : '▸'

      head.appendChild(main)
      head.appendChild(right)
      head.appendChild(chevron)
      head.addEventListener('click', () => toggleUsageMessage(message))
      card.appendChild(head)

      if (state.usageMessageOpen[message.turnId]) {
        const detail = document.createElement('div')
        detail.className = 'usage-message-detail'
        if (message.level === 'turn' || !message.calls) {
          renderUsageTurnSummary(detail, message)
        } else {
          const entry = state.usageMessageCalls[message.turnId]
          if (!entry || entry.loading) {
            usageEmpty(detail, '正在加载本次消息的 LLM 调用…')
          } else if (entry.error) {
            usageEmpty(detail, `加载失败：${entry.error}`)
          } else if (!entry.loaded) {
            usageEmpty(detail, '正在加载…')
          } else if (!entry.records.length) {
            usageEmpty(detail, '没有 LLM 调用记录')
          } else {
            renderUsageCalls(detail, entry.records)
          }
        }
        card.appendChild(detail)
      }
      el.usageMessages.appendChild(card)
    }
    if (state.usageMessagesMore || state.usageMessagesLoading) {
      const hint = document.createElement('div')
      hint.className = 'usage-more-hint'
      hint.textContent = state.usageMessagesLoading ? '正在加载更早…' : '上滑加载更早的对话'
      el.usageMessages.appendChild(hint)
    }
  }

  function renderUsageCalls(target, records) {
    const pricing = state.usageSummary?.pricing || state.usagePricing
    target.textContent = ''
    for (const [index, record] of records.entries()) {
      const item = document.createElement('div')
      item.className = 'record-item usage-call-item'
      const main = document.createElement('div')
      main.className = 'record-main'
      const title = document.createElement('div')
      title.className = 'record-title'
      const titleParts = [`#${index + 1}`, record.model || 'LLM 调用']
      if (record.subagent) titleParts.push('子任务')
      if (record.level === 'turn') titleParts.push(`整轮汇总 · ${record.turns || 0} 轮`)
      title.textContent = titleParts.join(' · ')
      const sub = document.createElement('div')
      sub.className = 'record-sub'
      const subParts = [formatTime(record.ts)]
      const rateText = formatCacheRate(record)
      if (rateText) subParts.push(rateText)
      const toolText = usageToolLine(record.tools)
      if (toolText) subParts.push(`工具 ${toolText}`)
      sub.textContent = subParts.join(' · ')
      main.appendChild(title)
      main.appendChild(sub)
      main.appendChild(usageTokenChips(record))

      const right = document.createElement('div')
      right.className = 'record-right'
      const tokens = document.createElement('div')
      tokens.textContent = `${formatTokenExact(usageTokenTotal(record))} tok`
      const status = document.createElement('div')
      status.className = record.status === 'error' ? 'record-error' : 'record-ok'
      status.textContent = record.status === 'error' ? '失败' : '成功'
      right.appendChild(tokens)
      if (pricing && record.estimatedCost != null) {
        const cost = document.createElement('div')
        cost.className = 'record-cost'
        cost.textContent = `≈ ${formatCost(record.estimatedCost, pricing.currency)}`
        right.appendChild(cost)
      }
      right.appendChild(status)
      item.appendChild(main)
      item.appendChild(right)
      target.appendChild(item)
    }
  }

  function renderUsageTurnSummary(target, message) {
    const pricing = state.usageSummary?.pricing || state.usagePricing
    target.textContent = ''
    const item = document.createElement('div')
    item.className = 'record-item usage-call-item'
    const main = document.createElement('div')
    main.className = 'record-main'
    const title = document.createElement('div')
    title.className = 'record-title'
    title.textContent = `整轮汇总 · ${message.legacyTurns || message.turnRecords || 0} 轮`
    const sub = document.createElement('div')
    sub.className = 'record-sub'
    const subParts = [formatTime(message.firstTs)]
    const rateText = formatCacheRate(message)
    if (rateText) subParts.push(rateText)
    const toolText = usageToolLine(message.tools)
    if (toolText) subParts.push(`工具 ${toolText}`)
    sub.textContent = subParts.join(' · ')
    main.appendChild(title)
    main.appendChild(sub)
    main.appendChild(usageTokenChips(message))
    const right = document.createElement('div')
    right.className = 'record-right'
    const tokens = document.createElement('div')
    tokens.textContent = `${formatTokenExact(message.totalTokens || 0)} tok`
    const status = document.createElement('div')
    status.className = message.status === 'error' ? 'record-error' : 'record-ok'
    status.textContent = message.status === 'error' ? '失败' : '成功'
    right.appendChild(tokens)
    if (pricing && message.estimatedCost != null) {
      const cost = document.createElement('div')
      cost.className = 'record-cost'
      cost.textContent = `≈ ${formatCost(message.estimatedCost, pricing.currency)}`
      right.appendChild(cost)
    }
    right.appendChild(status)
    item.appendChild(main)
    item.appendChild(right)
    target.appendChild(item)
  }

  function toggleUsageMessage(message) {
    const turnId = message.turnId
    const open = !state.usageMessageOpen[turnId]
    state.usageMessageOpen[turnId] = open
    if (open && message.calls > 0) {
      const entry = state.usageMessageCalls[turnId]
      if (!entry || (!entry.loaded && !entry.loading)) loadUsageMessageCalls(message)
    }
    renderUsageMessages()
  }

  async function loadUsageMessageCalls(message) {
    const turnId = message.turnId
    if (!turnId || state.usageMessageCalls[turnId]?.loading) return
    const requestKey = state.usageRequestKey
    state.usageMessageCalls[turnId] = {
      loading: true,
      loaded: false,
      error: '',
      records: [],
    }
    renderUsageMessages()
    try {
      const data = await api(`/api/v1/usage/message?turnId=${encodeURIComponent(turnId)}`)
      if (state.usageRequestKey !== requestKey) return
      state.usageMessageCalls[turnId] = {
        loading: false,
        loaded: true,
        error: '',
        records: Array.isArray(data.records) ? data.records : [],
      }
    } catch (err) {
      if (state.usageRequestKey !== requestKey) return
      state.usageMessageCalls[turnId] = {
        loading: false,
        loaded: false,
        error: err.message,
        records: [],
      }
    } finally {
      if (state.usageRequestKey === requestKey) renderUsageMessages()
    }
  }

  // ── settings ────────────────────────────────────────────────────────────

  async function loadSettings() {
    if (!state.token) return
    renderConnection()
    renderPersonaSummary()
    loadPersona().catch(() => {})
    refreshNotifyStatus()
    refreshUpdateSection()
    try {
      const data = await api('/api/v1/settings')
      state.settings = data.settings
      applyAssistantName(data.settings?.assistantName)
      state.models = Array.isArray(data.models) ? data.models : []
      renderModels()
      el.testModeToggle.checked = data.settings?.testMode !== false
      if (el.voiceReplyToggle) el.voiceReplyToggle.checked = !!data.settings?.voiceReply
      await loadDevices()
    } catch (err) {
      el.modelList.textContent = ''
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.textContent = `设置加载失败：${err.message}`
      el.modelList.appendChild(empty)
    }
  }

  function maskId(value) {
    const s = String(value || '').trim()
    if (!s) return '—'
    if (s.length <= 10) return `${s.slice(0, 3)}…${s.slice(-2)}`
    return `${s.slice(0, 6)}…${s.slice(-4)}`
  }

  function renderConnection() {
    if (!el.settingsStatus) return
    const me = state.me || {}
    el.settingsNickname.textContent = me.nickname || '—'
    el.settingsAccount.textContent = me.account || '—'
    el.settingsAccountId.textContent = maskId(me.accountId)
    el.settingsOwnerStatus.textContent = me.owner ? '已开启' : '未开启'
    el.settingsStatus.textContent = state.connectionStatus || '—'
    el.settingsUrl.textContent = state.url || '—'
  }

  function renderModels() {
    el.modelList.textContent = ''
    if (!state.models.length) {
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.textContent = '还没有用户模型配置；普通用户需要先配置自己的模型 API。点右上角添加。'
      el.modelList.appendChild(empty)
      return
    }
    for (const model of state.models) {
      const card = document.createElement('div')
      card.className = 'model-card'
      const main = document.createElement('div')
      main.className = 'model-main'
      const name = document.createElement('div')
      name.className = 'model-name'
      name.textContent = model.name || model.model || '未命名模型'
      const sub = document.createElement('div')
      sub.className = 'model-sub'
      sub.textContent = model.raw
        ? '原始 LLM 配置 · 已加密保存'
        : `${capabilityLabel(model.capability)} · ${model.provider || 'custom'} · ${model.model || '—'}`
      const key = document.createElement('div')
      key.className = 'model-sub ' + (model.hasKey ? 'key-ok' : 'key-missing')
      key.textContent = model.raw ? '配置已保存' : (model.hasKey ? 'API Key 已配置' : 'API Key 未配置')
      main.appendChild(name)
      main.appendChild(sub)
      main.appendChild(key)
      if (model.contextWindow) {
        const windowLine = document.createElement('div')
        windowLine.className = 'model-sub'
        windowLine.textContent = `上下文窗口：${formatTokens(model.contextWindow)} tokens`
        main.appendChild(windowLine)
      }
      card.appendChild(main)

      const actions = document.createElement('div')
      actions.className = 'model-actions'
      const edit = document.createElement('button')
      edit.className = 'ghost-btn'
      edit.textContent = '编辑'
      edit.addEventListener('click', () => openModelModal(model))
      const del = document.createElement('button')
      del.className = 'ghost-btn danger-btn'
      del.textContent = '删除'
      del.addEventListener('click', () => deleteModel(model))
      actions.appendChild(edit)
      actions.appendChild(del)
      card.appendChild(actions)
      el.modelList.appendChild(card)
    }
  }

  function capabilityLabel(capability) {
    return ({ chat: '对话', image: '图片', video: '视频', voice: '语音', embedding: 'Embedding' })[capability] || capability
  }

  function firstValue(...values) {
    for (const value of values) {
      if (value !== undefined && value !== null && String(value).trim() !== '') return value
    }
    return ''
  }

  /** 兼容常见 LLM 配置文件：顶层字段、config/credentials/auth、env.ANTHROPIC_*。 */
  function extractLlmConfig(parsed) {
    const env = (parsed.env && typeof parsed.env === 'object') ? parsed.env : {}
    const sources = [parsed, parsed.config, parsed.credentials, parsed.auth, parsed.authentication]
      .filter(object => object && typeof object === 'object')
    const sourceValue = (keys) => {
      for (const source of sources) {
        for (const key of keys) {
          const value = source[key]
          if (value !== undefined && value !== null && String(value).trim() !== '') return value
        }
      }
      return ''
    }
    const apiKey = firstValue(
      sourceValue(['apiKey', 'api_key', 'key', 'token', 'authToken', 'accessToken']),
      env.ANTHROPIC_API_KEY,
      env.ANTHROPIC_AUTH_TOKEN,
      env.OPENAI_API_KEY,
      env.API_KEY,
      env.TOKEN,
    )
    const baseUrl = firstValue(
      sourceValue(['baseUrl', 'base_url', 'baseURL', 'endpoint', 'url']),
      env.ANTHROPIC_BASE_URL,
      env.OPENAI_BASE_URL,
      env.BASE_URL,
      env.API_BASE_URL,
    )
    const model = firstValue(
      sourceValue(['model', 'model_name', 'modelName']),
      parsed.model_name,
      parsed.modelName,
    )
    const name = firstValue(sourceValue(['name', 'title', 'displayName']), model)
    const provider = firstValue(
      sourceValue(['provider', 'type']),
      env.OPENAI_API_KEY ? 'openai' : 'anthropic',
    )
    const inferredAuthMode = (env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_API_KEY)
      ? 'auth-token'
      : ((env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN) ? 'api-key' : 'both')
    const authMode = firstValue(sourceValue(['authMode', 'auth_mode']), env.AUTH_MODE, inferredAuthMode)
    return {
      apiKey: String(apiKey || '').trim(),
      baseUrl: String(baseUrl || '').trim(),
      model: String(model || '').trim(),
      name: String(name || '').trim(),
      provider: String(provider || 'anthropic'),
      authMode: String(authMode || 'both'),
      params: (parsed.params && typeof parsed.params === 'object') ? parsed.params : {},
      enabled: parsed.enabled !== false,
      priority: Number(parsed.priority) || 0,
    }
  }

  function syncModelFields() {
    const chat = el.modelCapability.value === 'chat'
    el.modelChatBox.classList.toggle('hidden', !chat)
    el.modelFields.classList.toggle('hidden', chat)
    el.modelHint.textContent = chat
      ? '整段 JSON 加密保存；兼容 Claude Code settings（env.ANTHROPIC_* / model）。编辑时留空保持原配置。'
      : '图片/视频/语音模型先保存配置，实际 provider 适配在下一阶段。'
  }

  function openModelModal(model) {
    state.editingModelId = model?.id || null
    el.modelModalTitle.textContent = model ? '编辑模型' : '添加模型'
    el.modelCapability.value = model?.capability || 'chat'
    el.modelName.value = model?.name || ''
    el.modelProvider.value = model?.provider || 'anthropic'
    el.modelBaseUrl.value = model?.baseUrl || ''
    el.modelId.value = model?.model || ''
    el.modelApiKey.value = ''
    el.modelEnabled.checked = model ? model.enabled !== false : true
    el.modelContextWindow.value = model?.contextWindow || ''
    el.modelTestResult.textContent = ''
    if (model?.raw) {
      el.modelConfigText.value = ''
      el.modelConfigText.placeholder = '已保存一份配置；留空保持不变，粘贴新的整段 JSON 会覆盖'
    } else if (!model || model.capability === 'chat') {
      const config = model
        ? {
            name: model.name || '',
            provider: model.provider || 'anthropic',
            baseUrl: model.baseUrl || '',
            model: model.model || '',
            apiKey: '',
            enabled: model.enabled !== false,
            authMode: model.authMode || 'both',
            priority: model.priority || 0,
            params: model.params || {},
          }
        : {
            name: '',
            provider: 'anthropic',
            baseUrl: '',
            model: '',
            apiKey: '',
            enabled: true,
          }
      el.modelConfigText.value = JSON.stringify(config, null, 2)
      el.modelConfigText.placeholder = '粘贴整段 LLM 配置 JSON'
    }
    syncModelFields()
    el.modelModal.classList.remove('hidden')
  }

  function closeModelModal() { el.modelModal.classList.add('hidden') }

  el.addModel.addEventListener('click', () => openModelModal(null))
  el.modelCancel.addEventListener('click', closeModelModal)
  el.modelCapability.addEventListener('change', syncModelFields)

  el.modelSave.addEventListener('click', async () => {
    const capability = el.modelCapability.value
    let body
    if (capability === 'chat') {
      const contextWindowText = (el.modelContextWindow?.value || '').trim()
      const contextWindow = contextWindowText ? Math.round(Number(contextWindowText)) : 0
      if (contextWindowText && (!Number.isFinite(contextWindow) || contextWindow < 100000 || contextWindow > 1000000)) {
        el.modelTestResult.textContent = '上下文窗口需在 100000–1000000 tokens 之间'
        return
      }
      const rawText = (el.modelConfigText.value || '').trim()
      const existing = state.models.find(m => m.id === state.editingModelId)
      if (!rawText) {
        if (!existing?.raw) {
          el.modelTestResult.textContent = '请粘贴整段 LLM 配置 JSON'
          return
        }
        // 编辑已有原始配置：留空只更新元数据，保留原配置
        body = { capability: 'chat', name: existing.name, enabled: existing.enabled, contextWindow }
      } else {
        let parsed
        try {
          parsed = JSON.parse(rawText)
        } catch {
          el.modelTestResult.textContent = 'JSON 格式错误，请检查逗号和引号'
          return
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          el.modelTestResult.textContent = '请粘贴一个 JSON 对象'
          return
        }
        body = {
          capability: 'chat',
          rawConfig: parsed,
          name: parsed.name || parsed.model || existing?.name || 'LLM 配置',
          contextWindow,
        }
      }
    } else {
      body = {
        capability,
        name: el.modelName.value.trim(),
        provider: el.modelProvider.value,
        baseUrl: el.modelBaseUrl.value.trim(),
        model: el.modelId.value.trim(),
        enabled: el.modelEnabled.checked,
      }
      if (el.modelApiKey.value) body.apiKey = el.modelApiKey.value
    }
    try {
      if (state.editingModelId) {
        await api(`/api/v1/settings/models/${encodeURIComponent(state.editingModelId)}`, { method: 'PUT', body })
      } else {
        await api('/api/v1/settings/models', { method: 'POST', body })
      }
      el.modelModal.classList.add('hidden')
      await loadSettings()
    } catch (err) {
      el.modelTestResult.textContent = `保存失败：${err.message}`
    }
  })

  el.modelTest.addEventListener('click', async () => {
    if (!state.editingModelId) {
      el.modelTestResult.textContent = '先保存模型，再测试连接'
      return
    }
    el.modelTestResult.textContent = '测试中…'
    try {
      const data = await api(`/api/v1/settings/models/${encodeURIComponent(state.editingModelId)}/test`, { method: 'POST' })
      el.modelTestResult.textContent = data.ok ? `连接成功（HTTP ${data.status || 200}）` : `连接失败：${data.error || '未知错误'}`
    } catch (err) {
      el.modelTestResult.textContent = `测试失败：${err.message}`
    }
  })

  async function deleteModel(model) {
    if (!confirm(`删除模型「${model.name || model.model}」？`)) return
    try {
      await api(`/api/v1/settings/models/${encodeURIComponent(model.id)}`, { method: 'DELETE' })
      await loadSettings()
    } catch (err) {
      toast(`删除失败：${err.message}`)
    }
  }

  async function loadDevices() {
    try {
      const data = await api('/api/v1/devices')
      el.deviceList.textContent = ''
      const devices = Array.isArray(data.devices) ? data.devices : []
      if (!devices.length) {
        const empty = document.createElement('div')
        empty.className = 'empty-state'
        empty.textContent = '还没有设备记录'
        el.deviceList.appendChild(empty)
        return
      }
      for (const device of devices) {
        const item = document.createElement('div')
        item.className = 'device-item'
        const name = document.createElement('span')
        const rawId = device.deviceId || ''
        const deviceName = device.name || 'App'
        name.textContent = rawId ? `${deviceName} · ${maskId(rawId)}` : deviceName
        const last = document.createElement('span')
        last.textContent = formatTime(device.lastSeen)
        item.appendChild(name)
        item.appendChild(last)
        el.deviceList.appendChild(item)
      }
    } catch {}
  }

  function openNativeSettings(method) {
    const bridge = notifyBridge()
    if (!bridge) return
    try {
      if (typeof bridge[method] === 'function') bridge[method]()
    } catch {}
  }

  if (el.openBatteryBtn) {
    el.openBatteryBtn.addEventListener('click', () => openNativeSettings('openBatterySettings'))
  }
  if (el.openStartupBtn) {
    el.openStartupBtn.addEventListener('click', () => openNativeSettings('openStartupSettings'))
  }
  if (el.openNotifySettingsBtn) {
    el.openNotifySettingsBtn.addEventListener('click', () => openNativeSettings('openNotificationSettings'))
  }
  if (el.openExactAlarmBtn) {
    el.openExactAlarmBtn.addEventListener('click', () => openNativeSettings('openExactAlarmSettings'))
  }
  if (el.openListenerSettingsBtn) {
    el.openListenerSettingsBtn.addEventListener('click', () => openNativeSettings('openNotificationListenerSettings'))
  }
  if (el.openAppSettingsBtn) {
    el.openAppSettingsBtn.addEventListener('click', () => openNativeSettings('openAppSettings'))
  }

  if (el.notifyTestBtn) {
    el.notifyTestBtn.addEventListener('click', () => {
      const bridge = notifyBridge()
      if (!bridge) return
      try {
        if (!bridge.hasPermission()) {
          bridge.requestPermission()
          el.notifyStatus.textContent = '等待系统通知权限…'
          setTimeout(refreshNotifyStatus, 1200)
          return
        }
        const ok = !!bridge.testNotification()
        el.notifyStatus.textContent = ok ? '测试通知已发送，看看通知栏喵' : '发送失败'
      } catch {
        el.notifyStatus.textContent = '发送失败'
      }
      setTimeout(refreshNotifyStatus, 2500)
    })
  }

  if (el.checkUpdateBtn) {
    el.checkUpdateBtn.addEventListener('click', () => { checkUpdate().catch(() => {}) })
  }
  if (el.installUpdateBtn) {
    el.installUpdateBtn.addEventListener('click', () => {
      const bridge = notifyBridge()
      if (!bridge || !state.updateInfo) return
      const url = absUrl(state.updateInfo.url)
      const fileName = `Jarvis-${state.updateInfo.version || 'update'}.apk`
      try {
        // 设置里的更新只负责把安装包交给浏览器；下载和安装由用户自己完成。
        if (typeof bridge.openExternal === 'function'
          && bridge.openExternal(browserSafeUrl(url))) {
          if (el.updateStatus) el.updateStatus.textContent = '已打开浏览器，下载完成后手动安装'
          return
        }
        if (typeof bridge.downloadFile === 'function') {
          const ok = bridge.downloadFile(url, fileName)
          if (el.updateStatus) el.updateStatus.textContent = ok
            ? '已开始下载，完成后点通知里的安装包安装'
            : '下载失败，请稍后重试'
        } else {
          window.location.href = url
        }
      } catch {
        if (el.updateStatus) el.updateStatus.textContent = '下载失败'
      }
    })
  }

  if (el.notifyToggle) {
    el.notifyToggle.addEventListener('change', () => {
      const enabled = !!el.notifyToggle.checked
      write(KEYS.notify, enabled ? '1' : '0')
      const bridge = notifyBridge()
      if (!bridge) {
        refreshNotifyStatus()
        return
      }
      try {
        bridge.setEnabled(enabled)
        if (enabled) bridge.requestPermission()
      } catch {}
      refreshNotifyStatus()
      setTimeout(refreshNotifyStatus, 800)
    })
  }

  el.testModeToggle.addEventListener('change', async () => {
    try {
      await api('/api/v1/settings', { method: 'PUT', body: { testMode: el.testModeToggle.checked } })
      if (el.testChip) el.testChip.textContent = el.testModeToggle.checked ? '测试' : 'App'
    } catch (err) {
      toast(`保存失败：${err.message}`)
    }
  })

  if (el.voiceReplyToggle) {
    el.voiceReplyToggle.addEventListener('change', async () => {
      const enabled = !!el.voiceReplyToggle.checked
      try {
        await api('/api/v1/settings', { method: 'PUT', body: { voiceReply: enabled } })
        if (state.settings) state.settings.voiceReply = enabled
        toast(enabled ? '语音回复已开启' : '语音回复已关闭')
      } catch (err) {
        el.voiceReplyToggle.checked = !enabled
        toast(`保存失败：${err.message}`)
      }
    })
  }

  // ── boot ────────────────────────────────────────────────────────────────

  window.addEventListener('error', event => {
    const message = event?.message || '未知错误'
    const empty = document.querySelector('#messages .empty-state')
    if (empty) empty.textContent = `页面出错：${message}`
  })
  window.addEventListener('unhandledrejection', event => {
    console.error('unhandled rejection', event.reason)
  })
  document.addEventListener('visibilitychange', () => {
    syncChatVisible()
    if (document.visibilityState === 'visible') {
      refreshCurrentSessionSoon()
      flushOutbox().catch(() => {})
      markReadSoon()
      refreshNotifyStatus()
    }
  })
  window.addEventListener('focus', () => {
    syncChatVisible()
    refreshCurrentSessionSoon()
  })
  window.addEventListener('blur', syncChatVisible)
  window.addEventListener('online', () => {
    refreshCurrentSessionSoon()
    flushOutbox().catch(() => {})
  })

  initConfig()
  renderConnection()
  showTab('chat')
  if (!state.token) {
    setStatus('未登录', 'offline')
    showLogin('')
    nativePageReady()
  } else {
    const cached = restoreSessionCache()
    if (cached) setStatus('连接中…（本地缓存）', '')
    connect()
    loadMe()
    loadPersona()
    loadMood().catch(() => {})
    loadSession().finally(nativePageReady)
  }
})()

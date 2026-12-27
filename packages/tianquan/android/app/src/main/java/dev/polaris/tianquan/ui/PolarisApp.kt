package dev.polaris.tianquan.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.polaris.tianquan.PolarisApplication
import dev.polaris.tianquan.data.ChatMessage
import dev.polaris.tianquan.data.MessageAttachment
import dev.polaris.tianquan.native.NativeTools
import dev.polaris.tianquan.notify.AppNotify
import dev.polaris.tianquan.notify.NotifyService
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.net.URLEncoder
import java.util.UUID

/** 进行中的回合状态（由 WS turn_status 驱动） */
data class RunState(val state: String, val tool: String, val since: Long)

private fun parseIsoMillis(value: String): Long =
    isoMillis(value).let { if (it > 0) it else System.currentTimeMillis() }

private fun parseSince(raw: Any?): Long = when (raw) {
    is Number -> {
        val v = raw.toLong()
        if (v in 1..9_999_999_999L) v * 1000 else v
    }
    is String -> isoMillis(raw).let { if (it > 0) it else System.currentTimeMillis() }
    else -> System.currentTimeMillis()
}

/** v1 会话消息（role: user / bot / system）→ App 的 ChatMessage（assistant / user / system） */
private fun parseV1Message(obj: JSONObject): ChatMessage? {
    val role = when (obj.optString("role")) {
        "user" -> "user"
        "bot" -> "assistant"
        "system" -> "system"
        else -> return null
    }
    return ChatMessage(
        id = obj.optString("id").ifBlank { UUID.randomUUID().toString() },
        seq = obj.optInt("seq"),
        role = role,
        text = obj.optString("text"),
        ts = parseIsoMillis(obj.optString("ts")),
        tag = obj.optString("tag", ""),
        cronSummary = obj.optString("cronSummary", ""),
        attachments = MessageAttachment.listFromJson(obj.optJSONArray("attachments")),
    )
}

@Composable
fun PolarisApp() {
    val context = LocalContext.current
    val app = context.applicationContext as PolarisApplication
    val prefs = app.prefs
    val client = app.client
    val native = remember { NativeTools(app) }
    val scope = rememberCoroutineScope()

    var loggedIn by remember { mutableStateOf(prefs.token.isNotBlank()) }
    var connected by remember { mutableStateOf(false) }
    val messages = remember { mutableStateListOf<ChatMessage>() }
    var assistantName by remember { mutableStateOf("Jarvis") }
    var owner by remember { mutableStateOf(false) }
    var mood by remember { mutableStateOf(0.0) }
    var moodSpecial by remember { mutableStateOf("") }
    var contextInfo by remember { mutableStateOf<JSONObject?>(null) }
    var running by remember { mutableStateOf<RunState?>(null) }
    var approval by remember { mutableStateOf<JSONObject?>(null) }
    var oldestSeq by remember { mutableStateOf(0) }
    var hasMore by remember { mutableStateOf(false) }
    var loadingOlder by remember { mutableStateOf(false) }
    var tab by remember { mutableStateOf("chat") }
    var unread by remember { mutableStateOf(0) }
    var subagentActive by remember { mutableStateOf(setOf<String>()) }

    LaunchedEffect(tab) {
        if (tab == "chat") unread = 0
    }

    fun logout() {
        client.disconnect()
        prefs.clearSession()
        messages.clear()
        connected = false
        running = null
        approval = null
        oldestSeq = 0
        hasMore = false
        loadingOlder = false
        unread = 0
        contextInfo = null
        subagentActive = emptySet()
        loggedIn = false
    }

    suspend fun loadSession() {
        val data = client.getJson("/api/v1/session/current").getOrNull() ?: return
        val arr = data.optJSONArray("messages")
        if (arr != null) {
            val out = mutableListOf<ChatMessage>()
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                parseV1Message(obj)?.let { out.add(it) }
            }
            messages.clear()
            messages.addAll(out)
        }
        owner = data.optBoolean("owner", owner)
        oldestSeq = data.optInt("oldestSeq", 0)
        hasMore = data.optBoolean("hasMore", false)
        val r = data.optJSONObject("running")
        running = if (r != null) RunState(r.optString("state").ifBlank { "thinking" }, "", parseSince(r.opt("since"))) else null
        // session/current 也带当前会话的上下文快照，顺手同步（不依赖 /api/v1/context 单独那一次请求）
        data.optJSONObject("context")?.let { contextInfo = it }
    }

    /** 上滑加载更早消息（v1: /api/v1/session/history?before=<oldestSeq>） */
    suspend fun loadOlder() {
        if (loadingOlder || !hasMore || oldestSeq <= 0) return
        loadingOlder = true
        try {
            val data = client.getJson("/api/v1/session/history?before=$oldestSeq&limit=120").getOrNull() ?: return
            val arr = data.optJSONArray("messages")
            if (arr != null) {
                val old = mutableListOf<ChatMessage>()
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    parseV1Message(obj)?.let { old.add(it) }
                }
                val existing = messages.map { it.id }.toSet()
                val fresh = old.filter { it.id !in existing }
                if (fresh.isNotEmpty()) messages.addAll(0, fresh)
            }
            oldestSeq = data.optInt("oldestSeq", oldestSeq)
            hasMore = data.optBoolean("hasMore", hasMore)
        } finally {
            loadingOlder = false
        }
    }

    suspend fun loadMood() {
        client.getJson("/api/v1/mood").onSuccess {
            mood = it.optDouble("mood", 0.0)
            moodSpecial = it.str("special")
        }
    }

    suspend fun loadContext() {
        client.getJson("/api/v1/context").onSuccess {
            contextInfo = it.optJSONObject("context")
        }
    }

    suspend fun loadSettings() {
        client.getJson("/api/v1/settings").onSuccess {
            val settings = it.optJSONObject("settings")
            val name = settings?.optString("assistantName", "").orEmpty().ifBlank { "Jarvis" }
            assistantName = name
        }
    }

    suspend fun loadApprovals() {
        client.getJson("/api/v1/admin/approvals").onSuccess {
            val list = it.optJSONArray("approvals")?.objects() ?: emptyList()
            approval = list.firstOrNull { a -> a.str("status").ifBlank { "pending" } == "pending" }
        }
    }

    LaunchedEffect(Unit) {
        val cached = ChatMessage.listFromJson(prefs.messagesJson)
        if (cached.isNotEmpty() && messages.isEmpty()) messages.addAll(cached)
    }

    LaunchedEffect(loggedIn) {
        if (loggedIn) {
            client.connect()
            runCatching { NotifyService.start(app) }
            // 冷启动先 REST 拉一遍：不依赖 WS hello 事件有没有赶上收集器，顶栏上下文窗口等立刻有数据
            loadSession()
            loadMood()
            loadContext()
            loadSettings()
            loadApprovals()
        } else {
            client.disconnect()
            runCatching { NotifyService.stop(app) }
        }
    }

    // 从后台切回前台时补一次刷新：上下文窗口、会话、心情拿最新快照（不重启进程也能更新）
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner, loggedIn) {
        if (!loggedIn) return@DisposableEffect onDispose {}
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                scope.launch {
                    if (!client.isConnected()) client.connect()
                    loadSession()
                    loadMood()
                    loadContext()
                    loadSettings()
                    loadApprovals()
                }
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    LaunchedEffect(Unit) {
        client.events.collect { event ->
            when (event.type) {
                "hello" -> {
                    connected = true
                    loadSession()
                    loadMood()
                    loadContext()
                    loadSettings()
                    loadApprovals()
                }
                "connection.failed" -> connected = false
                "connection.closed" -> {
                    connected = false
                    if (event.json.optInt("code") == 4401) logout()
                }

                "turn_status" -> {
                    when (event.json.optString("state")) {
                        "thinking" -> running = RunState("thinking", "", parseSince(event.json.opt("since")))
                        "writing" -> running = RunState("writing", "", running?.since ?: System.currentTimeMillis())
                        "tool" -> running = RunState("tool", event.json.optString("tool"), running?.since ?: System.currentTimeMillis())
                        "done" -> running = null
                    }
                    if (event.json.optString("state") == "done") scope.launch { loadContext() }
                }

                "context" -> {
                    contextInfo = event.json.optJSONObject("context")
                }

                "assistant" -> {
                    val text = event.json.optString("text")
                    if (text.isNotBlank()) {
                        val id = event.json.optString("id").ifBlank { UUID.randomUUID().toString() }
                        if (messages.none { it.id == id }) {
                            messages.add(
                                ChatMessage(
                                    id = id,
                                    role = "assistant",
                                    text = text,
                                    ts = parseIsoMillis(event.json.optString("timestamp")),
                                    tag = event.json.optString("tag", ""),
                                    cronSummary = event.json.optString("cronSummary", ""),
                                )
                            )
                            if (tab != "chat") unread += 1
                        }
                        val tag = event.json.optString("tag", "")
                        if (tag != "cron") {
                            val nid = event.json.optString("id").ifBlank { "t" + text.take(80).hashCode() }
                            runCatching { AppNotify.message(app, "assistant:" + nid, "Polaris", text) }
                        }
                    }
                }

                "approval_request" -> {
                    val ap = event.json.optJSONObject("approval")
                    if (ap != null) approval = ap
                }

                "subagent_status" -> {
                    val arr = event.json.optJSONArray("active")
                    val ids = mutableSetOf<String>()
                    if (arr != null) {
                        for (i in 0 until arr.length()) {
                            val id = arr.optJSONObject(i)?.optString("taskId").orEmpty()
                            if (id.isNotBlank()) ids.add(id)
                        }
                    }
                    subagentActive = ids
                }

                "subagent_task" -> {
                    val task = event.json.optJSONObject("task")
                    val id = task?.optString("taskId").orEmpty()
                    val status = task?.optString("status").orEmpty()
                    if (id.isNotBlank()) {
                        subagentActive = if (status == "queued" || status == "running") subagentActive + id else subagentActive - id
                    }
                }

                "error" -> {
                    running = null
                    val text = event.json.optString("text")
                    if (text.isNotBlank()) {
                        messages.add(
                            ChatMessage(
                                id = UUID.randomUUID().toString(),
                                role = "system",
                                text = text,
                            )
                        )
                    }
                }

                "file" -> {
                    // 服务端发来的媒体消息（语音回复 / 工具生成的图片·语音·视频）：作为助手消息附件展示
                    val fileId = event.json.optString("id")
                    if (fileId.isNotBlank()) {
                        val already = messages.any { m -> m.attachments.any { it.mediaId == fileId } }
                        if (!already) {
                            val fileName = event.json.optString("fileName").ifBlank { "文件" }
                            val mime = event.json.optString("mime").ifBlank {
                                when {
                                    fileName.endsWith(".mp3", ignoreCase = true) -> "audio/mpeg"
                                    fileName.endsWith(".wav", ignoreCase = true) -> "audio/wav"
                                    fileName.endsWith(".png", ignoreCase = true) -> "image/png"
                                    fileName.endsWith(".jpg", ignoreCase = true) || fileName.endsWith(".jpeg", ignoreCase = true) -> "image/jpeg"
                                    fileName.endsWith(".mp4", ignoreCase = true) -> "video/mp4"
                                    else -> ""
                                }
                            }
                            val kind = event.json.optString("kind").ifBlank {
                                when {
                                    mime.startsWith("image/") -> "image"
                                    mime.startsWith("video/") -> "video"
                                    mime.startsWith("audio/") -> "audio"
                                    else -> "file"
                                }
                            }
                            messages.add(
                                ChatMessage(
                                    id = "file-$fileId",
                                    role = "assistant",
                                    text = "",
                                    ts = parseIsoMillis(event.json.optString("timestamp")),
                                    attachments = listOf(
                                        MessageAttachment(
                                            id = fileId,
                                            mediaId = fileId,
                                            fileName = fileName,
                                            mime = mime,
                                            size = event.json.optLong("size", 0),
                                            kind = kind,
                                        )
                                    ),
                                )
                            )
                            if (tab != "chat") unread += 1
                        }
                    }
                }

                "delivery" -> {
                    val data = event.json.optJSONObject("delivery")
                    val content = data?.optString("content").orEmpty()
                    if (content.isNotBlank()) {
                        val id = data?.optString("id").orEmpty()
                        runCatching { AppNotify.message(app, if (id.isNotEmpty()) "delivery:" + id else "", "Polaris", content) }
                    }
                }

                "task.finished", "task.failed" -> {
                    val task = event.json.optJSONObject("task")
                    val prompt = task?.optString("prompt").orEmpty()
                    val status = if (event.type == "task.finished") "完成" else "失败"
                    if (prompt.isNotBlank()) {
                        val tid = task?.optString("taskId").orEmpty()
                        runCatching {
                            AppNotify.message(app, "task:" + tid + ":" + event.type, "任务" + status, prompt.take(120))
                        }
                    }
                }
            }
        }
    }

    LaunchedEffect(messages.size, messages.lastOrNull()?.text) {
        delay(50)
        prefs.messagesJson = ChatMessage.listToJson(messages)
    }

    if (!loggedIn) {
        LoginScreen(
            defaultServer = prefs.serverUrl,
            defaultUsername = prefs.username,
            client = client,
            onLogin = { server, username, token ->
                prefs.serverUrl = server
                prefs.username = username
                prefs.token = token
                loggedIn = true
                client.connect()
            },
        )
    } else {
        MainScreen(
            client = client,
            prefs = prefs,
            messages = messages,
            connected = connected,
            assistantName = assistantName,
            owner = owner,
            mood = mood,
            moodSpecial = moodSpecial,
            running = running,
            subagentActive = subagentActive,
            approval = approval,
            hasMore = hasMore,
            loadingOlder = loadingOlder,
            onLoadOlder = { loadOlder() },
            tab = tab,
            onTabChange = { tab = it },
            unread = unread,
            onSend = { text, attachments ->
                val messageId = UUID.randomUUID().toString()
                messages.add(ChatMessage(id = messageId, role = "user", text = text, attachments = attachments))
                scope.launch {
                    client.sendChat(text, messageId, attachments.map { it.id }).onFailure { err ->
                        running = null
                        messages.add(
                            ChatMessage(
                                id = UUID.randomUUID().toString(),
                                role = "system",
                                text = "发送失败：${err.message ?: "未知错误"}",
                            )
                        )
                    }
                }
            },
            onInterrupt = {
                scope.launch {
                    client.postJson("/api/v1/session/interrupt")
                        .onSuccess { running = null }
                        .onFailure { showToast(context, it.message ?: "打断失败") }
                }
            },
            onRefresh = {
                loadSession()
                loadMood()
                loadContext()
                loadSettings()
            },
            contextInfo = contextInfo,
            onRefreshContext = { scope.launch { loadContext() } },
            onSessionSwitched = {
                scope.launch {
                    unread = 0
                    loadSession()
                    loadContext()
                }
            },
            onAssistantNameChange = { assistantName = it },
            onApprovalDecision = { allow ->
                val id = approval?.optString("id").orEmpty()
                if (id.isNotBlank()) {
                    scope.launch {
                        client.postJson(
                            "/api/v1/admin/approvals/${URLEncoder.encode(id, "UTF-8")}/decide",
                            JSONObject().put("decision", if (allow) "allow" else "deny"),
                        )
                            .onSuccess {
                                approval = null
                                loadApprovals()
                            }
                            .onFailure { showToast(context, "审批失败：${it.message}") }
                    }
                }
            },
            onReconnect = {
                client.disconnect()
                client.connect()
            },
            onSendTestNotification = {
                runCatching { native.notify("Polaris", "测试通知：如果你看到这条，说明通知正常喵～") }
            },
            onLogout = { logout() },
        )
    }
}

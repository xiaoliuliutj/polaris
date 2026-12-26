package dev.polaris.tianquan.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import dev.polaris.tianquan.PolarisApplication
import dev.polaris.tianquan.data.ChatMessage
import dev.polaris.tianquan.native.NativeTools
import dev.polaris.tianquan.net.PolarisClient
import dev.polaris.tianquan.notify.NotifyService
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.util.UUID

/** 回合进行中的占位气泡（v1 没有 text.delta，靠 turn_status 展示状态，assistant 到达后移除） */
private const val PENDING_ID = "__pending__"

private fun parseIsoMillis(value: String): Long =
    runCatching { java.time.Instant.parse(value).toEpochMilli() }.getOrDefault(System.currentTimeMillis())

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
    )
}

private suspend fun fetchV1Messages(client: PolarisClient): List<ChatMessage>? {
    val data = client.getJson("/api/v1/session/current").getOrNull() ?: return null
    val arr = data.optJSONArray("messages") ?: return null
    val out = mutableListOf<ChatMessage>()
    for (i in 0 until arr.length()) {
        val obj = arr.optJSONObject(i) ?: continue
        parseV1Message(obj)?.let { out.add(it) }
    }
    return out
}

@Composable
fun PolarisApp() {
    val app = LocalContext.current.applicationContext as PolarisApplication
    val prefs = app.prefs
    val client = app.client
    val native = remember { NativeTools(app) }
    val scope = rememberCoroutineScope()

    var loggedIn by remember { mutableStateOf(prefs.token.isNotBlank()) }
    var connected by remember { mutableStateOf(false) }
    val messages = remember { mutableStateListOf<ChatMessage>() }

    fun setPendingStatus(label: String) {
        val index = messages.indexOfFirst { it.id == PENDING_ID }
        if (index >= 0) {
            messages[index] = messages[index].copy(text = label, pending = true)
        } else {
            messages.add(ChatMessage(id = PENDING_ID, role = "assistant", text = label, pending = true))
        }
    }

    fun clearPending() {
        messages.removeAll { it.id == PENDING_ID }
    }

    LaunchedEffect(Unit) {
        // 上次进程被杀时可能留下「思考中…」占位，恢复缓存时丢掉
        val cached = ChatMessage.listFromJson(prefs.messagesJson).filter { it.id != PENDING_ID }
        if (cached.isNotEmpty()) messages.addAll(cached)
    }

    LaunchedEffect(loggedIn) {
        if (loggedIn) {
            client.connect()
            runCatching { NotifyService.start(app) }
        } else {
            client.disconnect()
            runCatching { NotifyService.stop(app) }
        }
    }

    LaunchedEffect(Unit) {
        client.events.collect { event ->
            when (event.type) {
                "hello" -> {
                    connected = true
                    val loaded = fetchV1Messages(client)
                    if (loaded != null) {
                        messages.clear()
                        messages.addAll(loaded)
                    }
                }
                "connection.failed", "connection.closed" -> connected = false

                "turn_status" -> {
                    when (event.json.optString("state")) {
                        "done" -> clearPending()
                        "thinking" -> setPendingStatus("思考中…")
                        "writing" -> setPendingStatus("整理回复中…")
                        "tool" -> setPendingStatus("调用 ${event.json.optString("tool").ifBlank { "工具" }}…")
                    }
                }

                "assistant" -> {
                    clearPending()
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
                                )
                            )
                        }
                    }
                }

                "approval_request" -> {
                    val approval = event.json.optJSONObject("approval")
                    if (approval != null) {
                        val summary = approval.optString("summary").ifBlank { "需要审批" }
                        val id = "approval:${approval.optString("id")}"
                        if (messages.none { it.id == id }) {
                            messages.add(
                                ChatMessage(
                                    id = id,
                                    role = "system",
                                    text = "等待审批：$summary",
                                )
                            )
                        }
                    }
                }

                "error" -> {
                    clearPending()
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

                "delivery" -> {
                    val content = event.json.optJSONObject("delivery")?.optString("content").orEmpty()
                    if (content.isNotBlank()) runCatching { native.notify("Polaris", content) }
                }

                "task.finished", "task.failed" -> {
                    val task = event.json.optJSONObject("task")
                    val prompt = task?.optString("prompt").orEmpty()
                    val status = if (event.type == "task.finished") "完成" else "失败"
                    if (prompt.isNotBlank()) runCatching { native.notify("任务$status", prompt.take(120)) }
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
            onSend = { text ->
                val messageId = UUID.randomUUID().toString()
                messages.add(ChatMessage(id = messageId, role = "user", text = text))
                scope.launch {
                    client.sendChat(text, messageId).onFailure { err ->
                        clearPending()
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
            onLogout = {
                client.disconnect()
                prefs.clearSession()
                messages.clear()
                connected = false
                loggedIn = false
            },
        )
    }
}
